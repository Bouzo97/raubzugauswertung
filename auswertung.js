// ==UserScript==
// @name         Raubzug-Auswertung (Die Stämme)
// @namespace    die-staemme-raubzug-auswertung
// @version      1.1.0
// @description  Wertet gesammelte Rohstoffe (Raubzüge) pro Stamm aus der Rangliste aus, inkl. Raubzugsquote, BB-Code und CSV
// @match        https://*.die-staemme.de/game.php*
// @grant        none
// ==/UserScript==

/*
 * Raubzug-Auswertung für Die Stämme
 *
 * Nutzung:
 *  - Schnellleiste: javascript:$.getScript('https://DEINE-URL/raubzug-auswertung.js');void(0);
 *  - Tampermonkey: Datei als Userscript einfügen und USERSCRIPT_MODE auf true setzen
 *    (dann erscheint unten links ein kleiner Button, der das Fenster öffnet).
 *
 * Das Skript liest nur öffentliche Daten (map/player.txt, map/ally.txt) und die
 * Ranglistenseiten. Es führt keine Aktionen im Spiel aus.
 */
(function () {
  'use strict';

  // ---------------------------------------------------------------- Einstellungen
  const USERSCRIPT_MODE = false; // true = Button einblenden statt sofort öffnen

  const CFG = {
    pauseMs: 250,      // Pause zwischen zwei Seitenaufrufen
    maxSeiten: 400,    // Sicherheitsgrenze pro Rangliste
    // Ranglisten-Typen (falls die Welt andere Namen nutzt, hier anpassen):
    typRaubzug: 'scavenge',   // Gesammelte Rohstoffe (Raubzüge)
    // Soll-Modell für Raubzüge (siehe sollProTag):
    sollMax: 44000,    // feste Formel / Rückfallwert: 100 %-Beute pro Dorf und Tag bei großen Dörfern
    sollP0: 2000,      // Kurvenform: ab ca. 4.000 Punkten pro Dorf ist ein Dorf fast voll ausgelastet
    // Welt-Eichung: Median der Top-100-Rekorde (nur junge Rekorde) soll genau eichZiel % ergeben
    eichTop: 100,        // Plätze der Rekordliste, die als Vergleich dienen
    eichMaxAlter: 14,    // nur Rekorde der letzten X Tage (alte Rekorde passen nicht mehr zu den heutigen Punkten/Dörfern)
    eichMinAnzahl: 30,   // so viele Vergleichsspieler mindestens, sonst feste Formel
    eichZiel: 200,       // der Median der Vergleichsspieler entspricht dieser Quote in %
    eichTage: 7,         // Eichung höchstens so alt (danach automatisch neu)
    eichMin: 25000,      // Plausibilitätsgrenzen für die berechnete Eichung
    eichMax: 80000,
    histTage: 35,        // so lange werden die Messungen für den Vorher-Vergleich gespeichert
    zyklusStd: 4,        // Variante Truppen-Auslastung: Dauer eines Raubzug-Laufs in Stunden (alle Truppen, alle 4 Stufen)
    zielStd: 70,         // Vorauswahl Zielquote Punkte-Quote
    zielStdTruppen: 60,  // Vorauswahl Zielwert Truppen-Auslastung
    maxTage: 60,         // so lange wird das tägliche Maximum je Spieler gespeichert
  };

  // ---------------------------------------------------------------- Grundlagen
  const gd = window.game_data;
  if (window.top !== window.self) return;
  if (!gd) { alert('Bitte im Spiel ausführen (game.php).'); return; }
  if (window.__rzAuswertung) { if (!USERSCRIPT_MODE) window.__rzAuswertung.open(); return; }

  const nf = new Intl.NumberFormat('de-DE');
  const fmt = (n) => (n == null ? '–' : nf.format(Math.round(n)));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const NUM = /^(\d+|\d{1,3}(\.\d{3})+)$/;   // "1001" oder "5.222.447"
  const q = (sel) => document.querySelector('#rz-box ' + sel);

  // ---------------------------------------------------------------- Soll-Modell
  // Soll (= 100 %) pro Dorf und Tag = C * (1 - exp(-Punkte pro Dorf / sollP0)):
  // größere Dörfer schaffen mehr, ab ca. 4.000 Punkten pro Dorf flacht die Kurve ab.
  // C ist entweder fest (sollMax) oder wird aus der Rekordliste der Welt geeicht (siehe berechneEichung).
  function sollProTag(punkte, doerfer, C) {
    if (!doerfer || !punkte) return 0;
    const pd = punkte / doerfer;
    return doerfer * C * (1 - Math.exp(-pd / CFG.sollP0));
  }

  // ---------------------------------------------------------------- Daten holen
  async function holeText(url) {
    const r = await fetch(url, { credentials: 'same-origin' });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' bei ' + url);
    return r.text();
  }

  const dec = (s) => decodeURIComponent((s || '').replace(/\+/g, ' '));

  async function ladeWeltdaten() {
    const [pt, at] = await Promise.all([
      holeText(location.origin + '/map/player.txt'),
      holeText(location.origin + '/map/ally.txt'),
    ]);
    const players = pt.trim().split('\n').map((l) => {
      const c = l.split(',');
      return { id: c[0], name: dec(c[1]), ally: c[2], doerfer: +c[3], punkte: +c[4] };
    });
    const allies = at.trim().split('\n').map((l) => {
      const c = l.split(',');
      return { id: c[0], name: dec(c[1]), tag: dec(c[2]) };
    });
    return { players, allies };
  }

  // Liest NUR die Ranglisten-Tabelle (id endet auf "ranking_table"), nicht das Menü links.
  function parseRangliste(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const rows = [];
    const t = doc.querySelector('table[id$="ranking_table"]');
    if (!t) return { rows };
    const kopf = [...(t.querySelector('tr') ? t.querySelector('tr').children : [])].map((c) => c.textContent.trim().toLowerCase());
    const iW = kopf.findIndex((h) => h.startsWith('punkte'));
    const iD = kopf.findIndex((h) => h.startsWith('datum'));
    const zahl = (x) => { const z = String(x || '').replace(/\s/g, ''); return NUM.test(z) ? parseInt(z.replace(/\./g, ''), 10) : null; };
    t.querySelectorAll('tr').forEach((tr) => {
      const a = tr.querySelector('a[href*="screen=info_player"]');
      if (!a) return;
      const m = (a.getAttribute('href') || '').match(/[?&]id=(\d+)/);
      if (!m) return;
      const cells = [...tr.children].map((td) => td.textContent.trim().replace(/\s+/g, ' '));
      let wert = iW >= 0 ? zahl(cells[iW]) : null;
      if (wert == null) for (let i = cells.length - 1; i >= 1; i--) { const z = zahl(cells[i]); if (z != null) { wert = z; break; } }
      if (wert == null) return;
      rows.push({ id: m[1], wert, rang: zahl(cells[0]), datum: iD >= 0 ? cells[iD] : '' });
    });
    return { rows };
  }

  // Lädt eine "An einem Tag"-Rangliste vollständig: 25 Plätze pro Seite, immer ab dem ersten fehlenden Platz.
  // Ergebnis: Map Spieler-ID -> { wert, datum }
  async function ladeRangliste(mode, type, label, fortschritt, diag) {
    const basis = `${location.origin}/game.php?village=${gd.village.id}&screen=ranking&mode=${mode}&type=${type}`;
    const werte = new Map();
    const raenge = new Set();
    const d = { label, mode, type, seiten: [], param: 'offset', gesamt: 0, hoechsterRang: 0 };
    diag.push(d);
    let n = 0;
    const lueckenlos = () => { let k = 0; while (raenge.has(k + 1)) k++; return k; };

    async function seite(offset) {
      const url = `${basis}&offset=${offset}`;
      const html = await holeText(url);
      n++;
      const { rows } = parseRangliste(html);
      const vorher = werte.size, rvorher = raenge.size;
      rows.forEach((r) => {
        const alt = werte.get(r.id);
        if (!alt || alt.wert < r.wert) werte.set(r.id, { wert: r.wert, datum: r.datum, rang: r.rang });
        if (r.rang != null) raenge.add(r.rang);
      });
      const rr = rows.map((r) => r.rang).filter((x) => x != null);
      d.seiten.push({
        url: url.replace(location.origin, '').replace(/village=\d+&/, ''),
        zeilen: rows.length, neu: werte.size - vorher, neueRaenge: raenge.size - rvorher,
        rang: rr.length ? Math.min(...rr) + '-' + Math.max(...rr) : '?',
      });
      fortschritt(`${label}: Seite ${n} geladen (${werte.size} Spieler)…`);
      await sleep(CFG.pauseMs);
      return { rows, neueRaenge: raenge.size - rvorher };
    }

    let leer = 0;
    while (n < CFG.maxSeiten) {
      const t = await seite(lueckenlos());   // Seite beginnt bei Platz k+1
      if (n === 1 && !t.rows.length) throw new Error(`Keine Ranglisten-Zeilen erkannt (${label}).`);
      if (!t.rows.length) break;
      if (t.neueRaenge === 0) { if (++leer >= 2) break; } else leer = 0;   // hinter dem Listenende liefert das Spiel die letzte Seite erneut
    }
    if (!raenge.size) throw new Error(`Keine Platznummern erkannt (${label}).`);
    d.gesamt = werte.size;
    d.hoechsterRang = Math.max(...raenge);
    return werte;
  }

  const heuteDatum = () => { const t = new Date(); return [t.getDate(), t.getMonth() + 1, t.getFullYear()].map((x, i) => String(x).padStart(i < 2 ? 2 : 4, '0')).join('.'); };
  const istHeute = (datum) => /^heute$/i.test(datum || '') || (datum || '').trim() === heuteDatum();
  // "Heute"/"Gestern" -> echtes Datum (für BB-Code und CSV, die später gelesen werden)
  const datumAbs = (datum) => {
    const t = (datum || '').trim();
    const f = (d) => [d.getDate(), d.getMonth() + 1, d.getFullYear()].map((x, i) => String(x).padStart(i < 2 ? 2 : 4, '0')).join('.');
    if (/^heute$/i.test(t)) return f(new Date());
    if (/^gestern$/i.test(t)) { const d = new Date(); d.setDate(d.getDate() - 1); return f(d); }
    return t || '–';
  };

  // ---------------------------------------------------------------- Truppen-Modell (Variante "Truppen-Auslastung")
  // Maximum je Dorf und Tag, wenn man in festem Takt (z. B. alle 4 Stunden) ALLE Truppen auf alle 4 Raubzug-Stufen verteilt.
  // Beute je Lauf einer Stufe: R = Stufenfaktor * Tragekapazität.  Dauer: ((R^2 * 100)^Exponent + Basis-Sekunden) * Faktor.
  const RAUBEINH = ['spear', 'sword', 'axe', 'archer', 'light', 'marcher', 'heavy'];   // Einheiten, die auf Raubzug gehen können
  const TRAGE = { spear: 25, sword: 15, axe: 10, archer: 10, light: 80, marcher: 50, heavy: 50 };   // Tragekapazität je Einheit
  const SKEY2 = 'gi_scav_' + gd.world;      // gleiche Speicherstellen wie gesamt-iststand.js
  const DKEY = 'gi_dorf_' + gd.world;
  const MKEY = 'rz_max_' + gd.world;
  const SCAV_STANDARD = { exp: 0.45, ini: 1800, fac: 1, lf: [0.1, 0.25, 0.5, 0.75], carryF: 1, quelle: 'Standardwerte' };
  async function ladeScavKonst() {
    try { const c = JSON.parse(localStorage.getItem(SKEY2)); if (c && c.k && Date.now() - c.t < 30 * 864e5) return c.k; } catch (x) { /* neu lesen */ }
    try {
      const html = await holeText(`${location.origin}/game.php?${gd.village ? 'village=' + gd.village.id + '&' : ''}screen=place&mode=scavenge`);
      const num = (re) => { const m = html.match(re); return m ? parseFloat(m[1]) : null; };
      const lf = [...html.matchAll(/"loot_factor"\s*:\s*([0-9.]+)/g)].map((m) => parseFloat(m[1])).filter((v) => v > 0 && v <= 1).slice(0, 4);
      const k = { exp: num(/"duration_exponent"\s*:\s*([0-9.]+)/), ini: num(/"duration_initial_seconds"\s*:\s*([0-9.]+)/), fac: num(/"duration_factor"\s*:\s*([0-9.]+)/), lf, carryF: num(/"unit_carry_factor"\s*:\s*([0-9.]+)/) || 1, quelle: 'aus dem Spiel gelesen' };
      if (!(k.exp > 0 && k.ini >= 0 && k.fac > 0 && lf.length === 4 && lf.every((v, i) => i === 0 || v > lf[i - 1]))) throw new Error('Konstanten nicht gefunden');
      try { localStorage.setItem(SKEY2, JSON.stringify({ t: Date.now(), k })); } catch (x) { /* ignorieren */ }
      return k;
    } catch (x) { return SCAV_STANDARD; }
  }
  // Maximum pro Tag in einem Dorf mit Tragekapazität c bei Läufen von zH Stunden: Jede Stufe nimmt höchstens so viel Kapazität auf,
  // dass ihr Lauf genau zH Stunden dauert. Die Truppen füllen zuerst die Stufe mit dem höchsten Faktor (75 %), dann 50 %, 25 %, 10 %.
  function zyklusMax(c, K, zH) {
    const T = zH * 3600;
    if (!(c > 0) || !(T > K.ini * K.fac)) return 0;
    const Rmax = Math.sqrt(Math.pow(T / K.fac - K.ini, 1 / K.exp) / 100);   // größte Beute je Lauf bei dieser Laufzeit
    let rest = c, beute = 0;
    [...K.lf].sort((a, b) => b - a).forEach((l) => { const use = Math.min(rest, Rmax / l); beute += use * l; rest -= use; });
    return beute * 24 / zH;
  }
  function parseDoerfer(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    let tab = null;
    doc.querySelectorAll('table').forEach((t) => {
      if (tab || !t.rows.length) return;
      const cells = [...t.rows[0].cells];
      if (cells.length <= 25 && cells.filter((c) => c.querySelector('img[src*="unit_"]')).length >= 3) tab = t;
    });
    if (!tab) return null;
    const spalten = [];
    [...tab.rows[0].cells].forEach((c, i) => {
      const im = c.querySelector('img[src*="unit_"]');
      const m = im && (im.getAttribute('src') || '').match(/unit_([a-z]+)\./);
      if (m) spalten.push({ i, u: m[1] });
    });
    const zahl = (x) => { const z = String(x || '').replace(/[\s.]/g, ''); return /^\d+$/.test(z) ? parseInt(z, 10) : null; };
    const kaps = [];
    for (const tr of [...tab.rows].slice(1)) {
      if (/^zusammenfassung/i.test(tr.cells[0].textContent.trim())) continue;
      let kap = 0;
      for (const sp of spalten) {
        if (!RAUBEINH.includes(sp.u)) continue;
        const v = zahl(tr.cells[sp.i] && tr.cells[sp.i].textContent);
        if (v == null) return null;   // nicht freigegeben
        kap += v * (TRAGE[sp.u] || 0);
      }
      kaps.push(kap);
    }
    return kaps.length ? kaps : null;
  }
  // Truppen je Dorf aller Spieler lesen (Stamm > Mitglieder > Truppen > Spieler). Nicht lesbare Spieler: letzter gespeicherter Stand, falls vorhanden.
  async function leseDoerfer(ids, fortschritt) {
    const basis = `${location.origin}/game.php?${gd.village ? 'village=' + gd.village.id + '&' : ''}screen=ally&mode=members_troops`;
    let alt = {}; try { const o = JSON.parse(localStorage.getItem(DKEY)); alt = (o && o.p) || {}; } catch (e) { alt = {}; }
    const neu = {}, fehlt = [], ausCache = [];
    let n = 0;
    for (const id of ids) {
      n++;
      fortschritt(`Truppen je Dorf: Spieler ${n} von ${ids.length}…`);
      let k = null;
      try { k = parseDoerfer(await holeText(`${basis}&player_id=${id}`)); } catch (e) { k = null; }
      if (k) neu[id] = k; else if (alt[id]) ausCache.push(id); else fehlt.push(id);
      await sleep(CFG.pauseMs);
    }
    const p = Object.assign({}, alt, neu);
    try { localStorage.setItem(DKEY, JSON.stringify({ t: Date.now(), p })); } catch (e) { /* ignorieren */ }
    return { p, fehlt, ausCache };
  }
  // Tägliches Maximum je Spieler: { "2026-11-27": { z: 4, p: { id: Maximum } } } – damit ein Rekord später mit dem Maximum seines Rekordtags verglichen wird
  const ladeMax = () => { try { const h = JSON.parse(localStorage.getItem(MKEY)); return h && typeof h === 'object' ? h : {}; } catch (e) { return {}; } };
  function speichereMax(h) {
    const keys = Object.keys(h).sort();
    while (keys.length > CFG.maxTage) delete h[keys.shift()];
    try { localStorage.setItem(MKEY, JSON.stringify(h)); return true; } catch (e) { return false; }
  }
  // "Heute"/"Gestern"/"TT.MM.JJJJ" -> "JJJJ-MM-TT"
  function datumZuKey(datum) {
    const t = (datum || '').trim();
    const f = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (/^heute$/i.test(t)) return f(new Date());
    if (/^gestern$/i.test(t)) { const d = new Date(); d.setDate(d.getDate() - 1); return f(d); }
    const m = t.match(/^(\d{2})\.(\d{2})\.(\d{4})/);
    return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
  }

  // ---------------------------------------------------------------- Welt-Eichung
  const EKEY = 'rz_eich_' + gd.world;
  const median = (a) => { const t = [...a].sort((x, y) => x - y); const m = t.length >> 1; return t.length % 2 ? t[m] : (t[m - 1] + t[m]) / 2; };
  const alterInTagen = (datum) => {
    const t = (datum || '').trim();
    if (/^heute$/i.test(t)) return 0;
    if (/^gestern$/i.test(t)) return 1;
    const m = t.match(/^(\d{2})\.(\d{2})\.(\d{4})/);
    if (!m) return null;
    const h = new Date(); h.setHours(0, 0, 0, 0);
    return Math.round((h - new Date(+m[3], +m[2] - 1, +m[1])) / 864e5);
  };
  // Vergleich mit der Welt: Rekord pro Dorf der Top-100 (nur Rekorde der letzten Tage, damit Punkte/Dörfer noch passen),
  // geteilt durch die Kurve. Der MEDIAN ist unempfindlich gegen Ausreißer (z. B. Spieler, die viele Dörfer verloren haben).
  function berechneEichung(raub, players) {
    const byId = new Map(players.map((p) => [p.id, p]));
    const werte = [];
    raub.forEach((e, id) => {
      if (e.rang == null || e.rang > CFG.eichTop) return;
      const a = alterInTagen(e.datum);
      if (a == null || a > CFG.eichMaxAlter) return;
      const p = byId.get(id);
      if (!p || !p.doerfer || !p.punkte) return;
      werte.push(e.wert / p.doerfer / (1 - Math.exp(-(p.punkte / p.doerfer) / CFG.sollP0)));
    });
    if (werte.length < CFG.eichMinAnzahl) return null;
    const c = median(werte) / (CFG.eichZiel / 100);
    if (!(c >= CFG.eichMin && c <= CFG.eichMax)) return null;
    return { C: Math.round(c), n: werte.length, t: Date.now() };
  }
  const datumKurz = (t) => new Date(t).toLocaleDateString('de-DE');

  // ---------------------------------------------------------------- Altwerte (nur lokal im Browser)
  // Pro Tag und Modus wird je Spieler [Raubzugwert, Anteil des Tages] gespeichert: { "2026-11-19": { rekord: { p: { id: [wert, anteil] } } } }
  const HKEY = 'rz_hist_' + gd.world;
  const tagKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const keyAnzeige = (k) => k.split('-').reverse().join('.');
  function ladeHist() {
    try { const h = JSON.parse(localStorage.getItem(HKEY)); return h && typeof h === 'object' ? h : {}; } catch (x) { return {}; }
  }
  function speichereHist(h) {
    const keys = Object.keys(h).sort();
    while (keys.length > CFG.histTage) delete h[keys.shift()];
    try { localStorage.setItem(HKEY, JSON.stringify(h)); return true; } catch (x) { return false; }
  }
  const vz = (n) => (n > 0 ? '+' : n < 0 ? '−' : '±');
  const dvText = (r) => (r.dv == null ? '–' : vz(Math.round(r.dv)) + fmt(Math.abs(r.dv)));
  const dqText = (r) => { if (r.dq == null) return '–'; const n = Math.round(r.dq); return vz(n) + Math.abs(n) + ' PP'; };
  const dFarbe = (r) => (r.dq == null ? farbe[''] : r.dq >= 0.5 ? farbe['rz-ok'] : r.dq <= -0.5 ? farbe['rz-bad'] : '#666666');

  // ---------------------------------------------------------------- Auswertung
  let ergebnis = null;
  let sort = { k: 'quote', dir: -1 };

  async function starten(variante) {
    const truppen = variante === 'truppen';
    const modus = q('input[name=rz-modus]:checked').value;
    const tags = q('#rz-tags').value.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean);
    if (!tags.length) return setStatus('Bitte mindestens einen Stamm-Tag eingeben.', true);
    q('#rz-start').disabled = true; q('#rz-start-t').disabled = true;
    const hinweise = [];
    try {
      setStatus('Lade Welt-Daten…');
      const welt = await ladeWeltdaten();
      const tl = tags.map((t) => t.toLowerCase());
      const allies = welt.allies.filter((a) => tl.includes(a.tag.toLowerCase()));
      const gef = allies.map((a) => a.tag.toLowerCase());
      tags.filter((t) => !gef.includes(t.toLowerCase())).forEach((t) => hinweise.push(`Stamm-Tag "${t}" nicht gefunden.`));
      const tagVon = {}; allies.forEach((a) => (tagVon[a.id] = a.tag));
      const members = welt.players.filter((p) => tagVon[p.ally]);
      if (!members.length) throw new Error('Keine Spieler zu den eingegebenen Tags gefunden.');

      const diag = [];
      const raub = await ladeRangliste('in_a_day', CFG.typRaubzug, 'Raubzüge', setStatus, diag);

      // Messlatte (C): Welt-Eichung (höchstens eichTage alt) oder feste Formel
      let C = CFG.sollMax;
      let eichText = `Messlatte: feste Formel (C = ${fmt(C)} je Dorf)`;
      if (!truppen && q('input[name=rz-latte]:checked').value === 'welt') {
        let e = null;
        try { e = JSON.parse(localStorage.getItem(EKEY)); } catch (x) { e = null; }
        if (!(e && e.C)) e = null;
        const frisch = e && (Date.now() - e.t) < CFG.eichTage * 864e5 && !q('#rz-neueichen').checked;
        let alt = false;
        if (!frisch) {
          const neu = berechneEichung(raub, welt.players);
          if (neu) { e = neu; try { localStorage.setItem(EKEY, JSON.stringify(e)); } catch (x) { /* ignorieren */ } }
          else if (e) alt = true;
          else { e = null; hinweise.push('Welt-Eichung nicht möglich (zu wenige junge Rekorde in den Top 100) – feste Formel verwendet.'); }
        }
        if (e) {
          C = e.C;
          eichText = `Messlatte: Welt-Eichung vom ${datumKurz(e.t)} (C = ${fmt(C)} je Dorf; Median von ${e.n} Top-100-Spielern = ${CFG.eichZiel} %)` +
            (alt ? ' – Neuberechnung gerade nicht möglich, alte Eichung verwendet' : '');
        }
      }
      // Variante Truppen-Auslastung: Maximum je Spieler aus den Truppen je Dorf
      const Z = truppen ? +q('#rz-zyklus').value : null;
      const maxHeute = {}, maxHist = truppen ? ladeMax() : null;
      if (truppen) {
        setStatus('Lade Raubzug-Konstanten…');
        const K = await ladeScavKonst();
        const dk = await leseDoerfer(members.map((p) => p.id), setStatus);
        members.forEach((p) => { const k = dk.p[p.id]; maxHeute[p.id] = k && k.length ? k.reduce((a, c) => a + zyklusMax(c * K.carryF, K, Z), 0) : null; });
        const namen = (ids) => ids.map((id) => (members.find((p) => p.id === id) || {}).name || id).join(', ');
        if (dk.fehlt.length) hinweise.push(`Truppen nicht lesbar (keine Freigabe?): ${namen(dk.fehlt)} – für sie gibt es keine Auslastung ("–").`);
        if (dk.ausCache.length) hinweise.push(`Truppen aktuell nicht lesbar, gespeicherter Stand verwendet: ${namen(dk.ausCache)}.`);
        eichText = `Maßstab: Truppen-Modell – Läufe im ${Z}-Stunden-Takt, alle 4 Stufen, Truppen je Dorf (Konstanten: ${K.quelle})`;
      }
      hinweise.unshift(eichText);

      const jetzt = new Date();
      const stundenHeute = Math.max((jetzt.getHours() * 60 + jetzt.getMinutes()) / 60, 0.25);
      const heute = modus === 'heute';
      // Wert eines Spielers: nicht in der Liste = nie etwas erbeutet = 0.
      // Heute-Modus: nur exakt, wenn der Rekord von heute ist (dann ist Rekord = Wert seit 0 Uhr).
      const wertVon = (liste, id) => {
        const e = liste.get(id);
        if (!e) return { v: 0, datum: '' };
        if (!heute) return { v: e.wert, datum: e.datum };
        return istHeute(e.datum) ? { v: e.wert, datum: e.datum } : { v: null, datum: e.datum };
      };
      const rows = members.map((p) => {
        const r2 = wertVon(raub, p.id);
        let sollTag, maxEcht = null;
        if (truppen) {
          // Rekord wird mit dem Maximum seines Rekordtags verglichen (falls gespeichert), sonst mit dem heutigen
          const k = datumZuKey(r2.datum), h = k && maxHist[k];
          if (h && h.z === Z && h.p[p.id] != null && k !== tagKey(jetzt)) { sollTag = h.p[p.id]; maxEcht = true; }
          else { sollTag = maxHeute[p.id]; maxEcht = false; }
        } else sollTag = sollProTag(p.punkte, p.doerfer, C);
        const soll = sollTag == null ? null : heute ? sollTag * stundenHeute / 24 : sollTag;
        const r = {
          id: p.id, name: p.name, tag: tagVon[p.ally], punkte: p.punkte, doerfer: p.doerfer,
          raubzug: r2.v,
          soll, datum: r2.datum, quote: null, maxEcht,
        };
        r.quote = soll > 0 && r2.v != null ? (r2.v / soll) * 100 : null;
        return r;
      });

      // Vergleich mit der letzten Messung eines früheren Tages (gleicher Modus), dann heutige Messung speichern.
      // Die alte Beute wird mit dem heutigen Soll neu bewertet, damit nur die echte Veränderung zählt
      // (Eichung und Punkte ändern sich nicht in den Vergleich hinein).
      const hist = ladeHist();
      const heuteKey = tagKey(jetzt);
      const frueher = Object.keys(hist).filter((k) => k < heuteKey && hist[k] && hist[k][modus]).sort().pop();
      const basis = frueher ? hist[frueher][modus].p : null;
      const anteilJetzt = heute ? stundenHeute / 24 : 1;
      const vergleich = { datum: frueher ? keyAnzeige(frueher) : null, besser: 0, gleich: 0, schlechter: 0 };
      rows.forEach((r) => {
        r.dv = null; r.dq = null;
        const o = basis && basis[r.id];
        if (!o || r.raubzug == null) return;
        r.dv = r.raubzug - o[0];
        let sAlt;
        if (truppen) {
          const h = maxHist[frueher], m = h && h.z === Z && h.p[r.id] != null ? h.p[r.id] : maxHeute[r.id];
          sAlt = m == null ? 0 : m * o[1];
        } else sAlt = sollProTag(r.punkte, r.doerfer, C) * o[1];
        if (sAlt > 0 && r.quote != null) r.dq = r.quote - (o[0] / sAlt) * 100;
        const d = r.dq != null ? r.dq : null;
        if (d == null) return;
        if (d >= 0.5) vergleich.besser++; else if (d <= -0.5) vergleich.schlechter++; else vergleich.gleich++;
      });
      const tagSnap = hist[heuteKey] || (hist[heuteKey] = {});
      const snap = tagSnap[modus] || (tagSnap[modus] = { p: {} });
      rows.forEach((r) => { if (r.raubzug != null) snap.p[r.id] = [r.raubzug, +anteilJetzt.toFixed(4)]; });
      if (!speichereHist(hist)) hinweise.push('Altwerte konnten im Browser nicht gespeichert werden (Speicher gesperrt oder voll).');
      if (truppen) {
        const pm = {}; Object.keys(maxHeute).forEach((id) => { if (maxHeute[id] != null) pm[id] = Math.round(maxHeute[id]); });
        maxHist[heuteKey] = { z: Z, p: pm };
        if (!speichereMax(maxHist)) hinweise.push('Das tägliche Maximum konnte im Browser nicht gespeichert werden.');
        if (!heute) {
          const e1 = rows.filter((r) => r.maxEcht === true).length, e2 = rows.filter((r) => r.maxEcht === false && r.soll != null).length;
          hinweise.push(`Rekorde bewertet mit dem Maximum des Rekordtags: ${e1}, mit dem heutigen Maximum (für ältere Rekorde noch kein gespeichertes Maximum): ${e2}. Das tägliche Maximum wird ab jetzt bei jeder Auswertung gespeichert.`);
        }
      }

      if (heute) {
        const unbekannt = rows.filter((r) => r.raubzug == null).length;
        hinweise.push('Tagesaktuell: Das Spiel liefert nur den Tagesrekord, keinen Wert "seit 0 Uhr". Exakt sind daher nur Spieler, deren Rekord von heute ist (oder die noch nie etwas erbeutet haben).');
        if (unbekannt) hinweise.push(`${unbekannt} von ${rows.length} Spielern haben heute keinen neuen Rekord gesetzt: Ihr Tageswert ist nicht ablesbar (Anzeige "–"), er liegt höchstens beim Rekordwert.`);
      }
      diag[0].treffer = members.filter((p) => raub.has(p.id)).length;
      diag.forEach((x) => { x.mitglieder = members.length; });
      ergebnis = { rows, modus, hinweise, diag, eichText, vergleich, variante: truppen ? 'truppen' : 'punkte', zyklus: Z };
      q('#rz-ziel').value = truppen ? q('#rz-ziel-t').value : q('#rz-ziel-setup').value;
      zeigeErgebnis();
    } catch (e) {
      console.error(e);
      setStatus('Fehler: ' + e.message, true);
    } finally {
      q('#rz-start').disabled = false; q('#rz-start-t').disabled = false;
    }
  }

  // ---------------------------------------------------------------- Ausgabe
  // Beschriftungen je Variante
  const lbl = () => (ergebnis && ergebnis.variante === 'truppen'
    ? { soll: `Max. (${ergebnis.zyklus}-h-Modell)`, sollKurz: 'Max.', quote: 'Auslastung', dq: 'Δ Auslastung', ziel: 'Zielwert', titel: `Raubzug-Auswertung Welt ${gd.world} – Truppen-Auslastung (${ergebnis.zyklus}-h-Modell)`, datei: 'auslastung' }
    : { soll: 'Soll Raubzug', sollKurz: 'Soll', quote: 'Quote', dq: 'Δ Quote', ziel: 'Zielquote', titel: `Raubzug-Auswertung Welt ${gd.world}`, datei: 'raubzug' });
  const spalten = () => [
    { k: 'name', t: 'Spieler' }, { k: 'tag', t: 'Stamm' },
    { k: 'punkte', t: 'Punkte', n: 1 }, { k: 'doerfer', t: 'Dörfer', n: 1 },
    { k: 'raubzug', t: 'Raubzüge', n: 1 }, { k: 'soll', t: lbl().soll, n: 1 },
    { k: 'quote', t: lbl().quote, n: 1 },
    { k: 'dv', t: 'Δ Raubzüge', n: 1 }, { k: 'dq', t: lbl().dq, n: 1 },
  ];

  const zeigeStamm = () => { const c = q('#rz-stamm'); return !c || c.checked; };

  function sortiert() {
    const { k, dir } = sort;
    return [...ergebnis.rows].sort((a, b) => {
      const x = a[k], y = b[k];
      if (x == null && y == null) return 0;
      if (x == null) return 1;
      if (y == null) return -1;
      if (typeof x === 'string') return x.localeCompare(y, 'de') * dir;
      return (x - y) * dir;
    });
  }

  function klasse(r, ziel) {
    if (r.quote == null) return '';
    if (r.quote >= ziel) return 'rz-ok';
    if (r.quote >= ziel * 0.75) return 'rz-mid';
    return 'rz-bad';
  }
  const farbe = { 'rz-ok': '#2e7d32', 'rz-mid': '#e08a00', 'rz-bad': '#c62828', '': '#000000' };

  function zeigeErgebnis() {
    q('#rz-setup').style.display = 'none';
    q('#rz-result').style.display = 'block';
    renderTabelle();
  }

  function renderTabelle() {
    const ziel = +q('#rz-ziel').value;
    const rows = sortiert();
    const heute = ergebnis.modus === 'heute';
    const ok = rows.filter((r) => r.quote != null && r.quote >= ziel).length;
    const bewertet = rows.filter((r) => r.quote != null).length;
    const hinweisHtml = ergebnis.hinweise.length ? '<span style="color:#8a5a00">' + ergebnis.hinweise.map(esc).join('<br>') + '</span>' : '';
    const v = ergebnis.vergleich;
    const vergleichHtml = v.datum
      ? `<b>Vergleich mit der Messung vom ${v.datum}:</b> ${v.besser} verbessert, ${v.gleich} unverändert, ${v.schlechter} schlechter (${lbl().dq} in Prozentpunkten, PP).`
      : '<b>Noch kein Vergleichswert:</b> Die heutige Messung ist gespeichert, der Vergleich erscheint ab dem nächsten Tag.';
    q('#rz-summary').innerHTML = (heute && bewertet === 0)
      ? '<b>Noch keine Auswertung möglich.</b><br>' + hinweisHtml
      : `<b>${ok} von ${bewertet}</b> Spielern erreichen mindestens <b>${ziel} %</b> ${ergebnis.variante === 'truppen' ? 'Auslastung ihrer Truppen' : 'der Raubzugsquote'} ` +
        `(Modus: ${heute ? 'tagesaktuell' : 'Rekordwert (Tagesbester)'}).<br>` + vergleichHtml + (hinweisHtml ? '<br>' + hinweisHtml : '');
    q('#rz-diag').value = diagText();
    q('#rz-zieltxt').textContent = lbl().ziel + ':';
    q('#rz-erkl').innerHTML = erklaerung();
    const cols = (heute ? spalten() : [...spalten(), { k: 'datum', t: 'Raubzug-Rekord am' }]).filter((c) => c.k !== 'tag' || zeigeStamm());
    let h = '<table class="rz-tab"><thead><tr><th>#</th>' +
      cols.map((c) => `<th data-k="${c.k}" style="cursor:pointer">${c.t}${sort.k === c.k ? (sort.dir > 0 ? ' ▲' : ' ▼') : ''}</th>`).join('') + '</tr></thead><tbody>';
    rows.forEach((r, i) => {
      const cls = klasse(r, ziel);
      h += `<tr class="${cls}"><td>${i + 1}</td><td>${esc(r.name)}</td>${zeigeStamm() ? `<td>${esc(r.tag)}</td>` : ''}` +
        `<td class="n">${fmt(r.punkte)}</td><td class="n">${fmt(r.doerfer)}</td>` +
        `<td class="n">${fmt(r.raubzug)}</td>` +
        `<td class="n">${fmt(r.soll)}</td><td class="n"><b>${r.quote == null ? '–' : r.quote.toFixed(0) + ' %'}</b></td>` +
        `<td class="n" style="color:${dFarbe(r)}">${dvText(r)}</td><td class="n" style="color:${dFarbe(r)}"><b>${dqText(r)}</b></td>` +
        (heute ? '' : `<td>${esc(r.datum || '–')}</td>`) + '</tr>';
    });
    q('#rz-table').innerHTML = h + '</tbody></table>';
    q('#rz-table').querySelectorAll('th[data-k]').forEach((th) => {
      th.onclick = () => { const k = th.dataset.k; sort = { k, dir: sort.k === k ? -sort.dir : (k === 'name' || k === 'tag' ? 1 : -1) }; renderTabelle(); };
    });
  }

  function erklaerung() {
    if (ergebnis.variante === 'truppen') {
      return `Auslastung = Raubzug-Beute ÷ Maximum. Das Maximum ist das, was ein Spieler mit seinen eigenen Truppen schaffen kann: Truppen je Dorf, alle vier Raubzug-Stufen, Läufe im ${ergebnis.zyklus}-Stunden-Takt ` +
        `(${(24 / ergebnis.zyklus).toFixed(ergebnis.zyklus % 1 || 24 % ergebnis.zyklus ? 1 : 0)} Läufe pro Tag). Die Truppen füllen zuerst die 75-%-Stufe, dann 50, 25 und 10 %; wer weniger Truppen hat, hat ein niedrigeres Maximum. ` +
        `Werte über 100 % sind möglich (z. B. bei häufigerem Einloggen). Ein Rekord wird mit dem Maximum seines Rekordtags verglichen, sobald dieses gespeichert ist (sonst mit dem heutigen). ` +
        `${lbl().dq} = Auslastung jetzt minus Auslastung der letzten Messung eines früheren Tages, in Prozentpunkten (PP).`;
    }
    return `Quote = Raubzug-Beute ÷ Soll. Das Soll (100 %) pro Dorf = C × (1 − e^(−Punkte pro Dorf ÷ ${CFG.sollP0})), mal Dörferzahl. Bei der Welt-Eichung ist C so gewählt, dass der Median der Top 100 (Rekorde der letzten ${CFG.eichMaxAlter} Tage) ${CFG.eichZiel} % ergibt. ` +
      'Bei „tagesaktuell“ wird das Soll auf die seit 0 Uhr vergangene Zeit umgerechnet. Δ Quote = Quote jetzt minus Quote der letzten Messung eines früheren Tages (alte Beute mit dem heutigen Soll bewertet), in Prozentpunkten (PP); jede Auswertung speichert die Werte im Browser.';
  }

  function diagText() {
    return (ergebnis.eichText || '') + '\n' + (ergebnis.diag || []).map((d) => {
      const kopf = `${d.label} (mode=${d.mode}, type=${d.type}): ${d.seiten.length} Seite(n), ${d.gesamt} Spieler, höchster Rang ${d.hoechsterRang}, ` +
        `Treffer im Stamm ${d.treffer}/${d.mitglieder}, Parameter: ${d.param || 'keiner'}`;
      const z = (x) => `  ${x.url} -> Zeilen ${x.zeilen}, neu ${x.neu}, Ränge ${x.rang}`;
      const sp = d.seiten.length > 14 ? [...d.seiten.slice(0, 8), null, ...d.seiten.slice(-4)] : d.seiten;
      return kopf + '\n' + sp.map((x) => (x ? z(x) : '  …')).join('\n');
    }).join('\n');
  }

  function bbCode() {
    const ziel = +q('#rz-ziel').value;
    const heute = ergebnis.modus === 'heute';
    const rows = sortiert();
    const L = lbl();
    let t = `[b]${L.titel}[/b] – ${heute ? 'tagesaktuell' : 'Rekordwerte (Tagesbester)'}, ${L.ziel} ${ziel} %\n`;
    t += `[table]\n[**]#[||]Spieler${zeigeStamm() ? '[||]Stamm' : ''}[||]Punkte[||]Raubzüge[||]${L.sollKurz}[||]${L.quote}[||]${L.dq}[||]Rekord am[/**]\n`;
    rows.forEach((r, i) => {
      const c = farbe[klasse(r, ziel)];
      const alt = alterInTagen(r.datum);
      const dc = alt == null ? farbe[''] : alt > 14 ? farbe['rz-bad'] : alt > 7 ? farbe['rz-mid'] : farbe['rz-ok'];   // gleiche Farben wie die Quote: grün bis 7 Tage, gelb/orange über 7, rot über 14
      t += `[*]${i + 1}[|][player]${r.name}[/player]${zeigeStamm() ? '[|]' + r.tag : ''}[|]${fmt(r.punkte)}[|]${fmt(r.raubzug)}[|]${fmt(r.soll)}[|][color=${c}][b]${r.quote == null ? '–' : r.quote.toFixed(0) + ' %'}[/b][/color][|][color=${dFarbe(r)}]${dqText(r)}[/color][|][color=${dc}]${datumAbs(r.datum)}[/color]\n`;
    });
    t += '[/table]';
    if (ergebnis.variante === 'truppen') t += `\nAuslastung = Rekord-Beute ÷ Maximum. Maximum = alle Truppen je Dorf, alle 4 Raubzug-Stufen, Läufe im ${ergebnis.zyklus}-Stunden-Takt.`;
    if (ergebnis.vergleich.datum) t += `\n${L.dq} = Veränderung in Prozentpunkten (PP) gegenüber der Messung vom ${ergebnis.vergleich.datum}.`;
    return t;
  }

  function csv() {
    const heute = ergebnis.modus === 'heute';
    const z = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const nz = (v) => (v == null ? '' : String(Math.round(v)));
    const kopf = ['Rang', 'Spieler'].concat(zeigeStamm() ? ['Stamm'] : [], ['Punkte', 'Doerfer', 'Raubzuege', ergebnis.variante === 'truppen' ? 'Max_Raubzug' : 'Soll_Raubzug', ergebnis.variante === 'truppen' ? 'Auslastung_Prozent' : 'Quote_Prozent', 'Delta_Raubzuege', ergebnis.variante === 'truppen' ? 'Delta_Auslastung_PP' : 'Delta_Quote_PP', 'Vergleich_mit']);
    if (!heute) kopf.push('Raubzug_Rekord_am');
    const lines = [kopf.map(z).join(';')];
    sortiert().forEach((r, i) => {
      const l = [i + 1, r.name].concat(zeigeStamm() ? [r.tag] : [], [nz(r.punkte), nz(r.doerfer), nz(r.raubzug), nz(r.soll), r.quote == null ? '' : r.quote.toFixed(1).replace('.', ',')]);
      l.push(r.dv == null ? '' : Math.round(r.dv), r.dq == null ? '' : r.dq.toFixed(1).replace('.', ','), r.dq == null ? '' : ergebnis.vergleich.datum);
      if (!heute) l.push(datumAbs(r.datum));
      lines.push(l.map(z).join(';'));
    });
    return '\ufeff' + lines.join('\r\n');
  }

  // Tabelle als Bild (PNG) zeichnen, z. B. zum Hochladen oder Einfügen in Discord
  function bildCanvas() {
    const ziel = +q('#rz-ziel').value;
    const heute = ergebnis.modus === 'heute';
    const rows = sortiert();
    const cols = [
      { t: '#', f: (r, i) => String(i + 1), r: 1 },
      { t: 'Spieler', f: (r) => r.name },
      ...(zeigeStamm() ? [{ t: 'Stamm', f: (r) => r.tag }] : []),
      { t: 'Punkte', f: (r) => fmt(r.punkte), r: 1 },
      { t: 'Dörfer', f: (r) => fmt(r.doerfer), r: 1 },
      { t: 'Raubzüge', f: (r) => fmt(r.raubzug), r: 1 },
      { t: lbl().sollKurz, f: (r) => fmt(r.soll), r: 1 },
      { t: lbl().quote, f: (r) => (r.quote == null ? '–' : r.quote.toFixed(0) + ' %'), r: 1, b: 1 },
      { t: 'Δ Raubzüge', f: dvText, r: 1, d: 1 },
      { t: lbl().dq, f: dqText, r: 1, b: 1, d: 1 },
    ];
    cols.push({ t: 'Rekord am', f: (r) => datumAbs(r.datum), rek: 1 });
    const S = 2, H = 26, PAD = 10, FONT = '14px Arial, sans-serif', FB = 'bold 14px Arial, sans-serif';
    const m = document.createElement('canvas').getContext('2d');
    cols.forEach((c) => {
      m.font = FB;
      let w = m.measureText(c.t).width;
      rows.forEach((r, i) => { m.font = c.b ? FB : FONT; w = Math.max(w, m.measureText(c.f(r, i)).width); });
      c.w = Math.ceil(w) + PAD * 2;
    });
    const breite = cols.reduce((a, c) => a + c.w, 0);
    const titel = `${lbl().titel} – ${heute ? 'tagesaktuell' : 'Rekordwerte (Tagesbester)'}, ${lbl().ziel} ${ziel} %`;
    const v = ergebnis.vergleich;
    const unter = (v.datum ? `${lbl().dq} = Veränderung in Prozentpunkten (PP) gegenüber der Messung vom ${v.datum}` : 'Noch kein Vergleichswert (erste Messung)') +
      ` · Stand ${new Date().toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })}`;
    const kopfH = 34, fussH = 26;
    const W = Math.max(breite, 420), Ht = kopfH + H * (rows.length + 1) + fussH;
    const cv = document.createElement('canvas');
    cv.width = W * S; cv.height = Ht * S;
    const g = cv.getContext('2d');
    g.scale(S, S);
    g.fillStyle = '#f4e4bc'; g.fillRect(0, 0, W, Ht);
    g.textBaseline = 'middle';
    g.fillStyle = '#000'; g.font = 'bold 16px Arial, sans-serif'; g.textAlign = 'left';
    g.fillText(titel, 10, kopfH / 2);
    const bg = { 'rz-ok': '#d9efd6', 'rz-mid': '#fbe8b8', 'rz-bad': '#f2cccc', '': '#f4e4bc' };
    // Kopfzeile
    let y = kopfH;
    g.fillStyle = '#c1a264'; g.fillRect(0, y, W, H);
    const zelle = (c, x, text, fett) => {
      g.font = fett ? FB : FONT;
      if (c.r) { g.textAlign = 'right'; g.fillText(text, x + c.w - PAD, y + H / 2); }
      else { g.textAlign = 'left'; g.fillText(text, x + PAD, y + H / 2); }
    };
    let x = 0;
    g.fillStyle = '#000';
    cols.forEach((c) => { zelle(c, x, c.t, true); x += c.w; });
    rows.forEach((r, i) => {
      y = kopfH + H * (i + 1);
      const kl = klasse(r, ziel);
      g.fillStyle = bg[kl]; g.fillRect(0, y, W, H);
      g.fillStyle = '#d8c18a'; g.fillRect(0, y + H - 1, W, 1);
      x = 0;
      cols.forEach((c) => {
        if (c.d) g.fillStyle = dFarbe(r);
        else if (c.rek) { const a = alterInTagen(r.datum); g.fillStyle = a == null ? '#000' : a > 14 ? farbe['rz-bad'] : a > 7 ? farbe['rz-mid'] : farbe['rz-ok']; }
        else g.fillStyle = '#000';
        zelle(c, x, c.f(r, i), c.b);
        x += c.w;
      });
    });
    g.fillStyle = '#555'; g.font = '11px Arial, sans-serif'; g.textAlign = 'left';
    g.fillText(unter, 10, Ht - fussH / 2);
    return cv;
  }
  const bildName = () => `${lbl().datei}_${gd.world}_${ergebnis.modus}_${new Date().toISOString().slice(0, 10)}.png`;
  function bildBlob() { return new Promise((res) => bildCanvas().toBlob(res, 'image/png')); }
  async function bildSpeichern() {
    const b = await bildBlob();
    const url = URL.createObjectURL(b);
    const a = document.createElement('a');
    a.href = url; a.download = bildName();
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
  async function bildKopieren() {
    const st = q('#rz-bildstatus');
    try {
      if (!(navigator.clipboard && window.ClipboardItem)) throw new Error('nicht unterstützt');
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': bildBlob() })]);
      st.textContent = 'Bild kopiert – in Discord einfach mit Strg+V einfügen.';
    } catch (e) {
      st.textContent = 'Kopieren nicht möglich – bitte „Als Bild speichern“ nutzen.';
    }
  }

  function download(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  function kopieren(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
    const ta = q('#rz-bb'); ta.select(); document.execCommand('copy');
  }

  function setStatus(t, fehler) {
    const el = q('#rz-status');
    el.textContent = t; el.style.color = fehler ? '#c62828' : '#000';
  }

  // ---------------------------------------------------------------- Fenster
  function bauen() {
    if (document.getElementById('rz-box')) return;
    const style = document.createElement('style');
    style.textContent = `
      #rz-box{position:fixed;top:4vh;left:50%;transform:translateX(-50%);width:min(1100px,96vw);max-height:92vh;overflow:auto;z-index:99999;background:#f4e4bc;border:2px solid #7d510f;padding:12px;font-size:12px;color:#000;box-shadow:0 4px 20px rgba(0,0,0,.5)}
      #rz-box h3{margin:0 0 8px}
      #rz-box .rz-close{position:absolute;right:8px;top:6px;cursor:pointer;font-size:18px;font-weight:bold}
      #rz-box label{margin-right:12px}
      #rz-box textarea{width:100%;box-sizing:border-box}
      #rz-box .rz-tab{border-collapse:collapse;width:100%}
      #rz-box .rz-tab th{background:#c1a264;padding:3px 6px;text-align:left;white-space:nowrap}
      #rz-box .rz-tab td{padding:2px 6px;border-bottom:1px solid #d8c18a}
      #rz-box .rz-tab td.n{text-align:right}
      #rz-box .rz-ok td{background:#d9efd6}#rz-box .rz-mid td{background:#fbe8b8}#rz-box .rz-bad td{background:#f2cccc}
      #rz-box button{margin:4px 6px 4px 0;cursor:pointer}
      #rz-table{max-height:55vh;overflow:auto;margin-top:6px}
      #rz-box .rz-var{border:1px solid #7d510f;padding:8px;margin:8px 0;background:#f9eed0}
      #rz-box .rz-hint{color:#555}
    `;
    document.head.appendChild(style);
    const zielOptF = (std) => { const o = []; for (let p = 120; p >= 10; p -= 5) o.push(`<option value="${p}"${p === std ? ' selected' : ''}>${p} %</option>`); return o.join(''); };
    const zielOpt = [zielOptF(CFG.zielStd)];
    const zyklusOpt = [1, 2, 3, 4, 6, 8, 12, 24].map((h) => `<option value="${h}"${h === CFG.zyklusStd ? ' selected' : ''}>${h} Stunde${h > 1 ? 'n' : ''}</option>`).join('');
    const box = document.createElement('div');
    box.id = 'rz-box';
    box.innerHTML = `
      <span class="rz-close" title="Schließen">×</span>
      <h3>Raubzug-Auswertung – Welt ${esc(gd.world)}</h3>
      <div id="rz-setup">
        <p><b>1. Wert wählen</b><br>
          <label><input type="radio" name="rz-modus" value="rekord" checked> Maximalwert (Tagesrekord aus der Rangliste)</label><br>
          <label><input type="radio" name="rz-modus" value="heute"> Tagesaktuell (0 Uhr bis jetzt; exakt nur für Spieler mit Rekord von heute)</label></p>
        <p><b>2. Stamm-Tags</b> (einer pro Zeile oder mit Komma getrennt)<br>
          <textarea id="rz-tags" rows="3" placeholder="z. B. ABC, XYZ"></textarea></p>
        <p><b>3. Variante wählen</b> – der jeweilige Button startet die Auswertung</p>
        <div class="rz-var">
          <b>Punkte-Quote (Standard, wie im Forum)</b><br>
          <span class="rz-hint">Misst jeden Spieler an seinen Punkten und Dörfern. Maßstab: Welt-Eichung über die Top 100.</span><br>
          Zielquote (ab diesem Wert gilt ein Spieler als zufriedenstellend): <select id="rz-ziel-setup">${zielOpt.join('')}</select><br>
          <label><input type="radio" name="rz-latte" value="welt" checked> Welt-Eichung: Median der Top 100 der Rekordliste = ${CFG.eichZiel} % (höchstens alle ${CFG.eichTage} Tage neu berechnet)</label><br>
          <label><input type="radio" name="rz-latte" value="fest"> Feste Formel</label>
          <label><input type="checkbox" id="rz-neueichen"> Eichung jetzt neu berechnen</label><br>
          <button id="rz-start">Auswerten: Punkte-Quote</button>
        </div>
        <div class="rz-var">
          <b>Truppen-Auslastung (feste Läufe, alle Stufen)</b><br>
          <span class="rz-hint">Misst jeden Spieler an seinen eigenen Truppen: Was wäre möglich, wenn alle Truppen je Dorf im festen Takt auf alle 4 Raubzug-Stufen geschickt werden? Wer weniger Truppen hat, hat ein niedrigeres Maximum. Liest dafür die Truppen je Dorf (Freigabe nötig, ein Abruf je Spieler).</span><br>
          Dauer eines Laufs: <select id="rz-zyklus">${zyklusOpt}</select>
          &nbsp; Zielwert: <select id="rz-ziel-t">${zielOptF(CFG.zielStdTruppen)}</select><br>
          <button id="rz-start-t">Auswerten: Truppen-Auslastung</button>
        </div>
        <button id="rz-histloesch" title="Löscht die im Browser gespeicherten Altwerte für den Vergleich mit dem Vortag">Altwerte löschen</button>
        <div id="rz-status" style="margin-top:6px"></div>
      </div>
      <div id="rz-result" style="display:none">
        <div><span id="rz-zieltxt">Zielquote:</span> <select id="rz-ziel">${zielOptF(120).replace(/ selected/,'')}</select> <label><input type="checkbox" id="rz-stamm" checked> Stamm anzeigen</label>
          <button id="rz-bbbtn">BB-Code</button><button id="rz-pngbtn" title="Tabelle als Bild, z. B. zum Hochladen in Discord">Als Bild speichern (PNG)</button><button id="rz-pngcopy" title="Bild in die Zwischenablage, dann in Discord mit Strg+V einfügen">Bild kopieren</button><button id="rz-csvbtn">CSV herunterladen</button><button id="rz-neu">Neue Auswertung</button></div>
        <div id="rz-bildstatus" style="color:#2e5d2e"></div>
        <div id="rz-summary" style="margin:6px 0"></div>
        <div id="rz-bbwrap" style="display:none"><textarea id="rz-bb" rows="8" readonly></textarea><button id="rz-copy">In Zwischenablage kopieren</button></div>
        <div id="rz-table"></div>
        <details style="margin-top:8px"><summary>Diagnose (bei Problemen kopieren und mir schicken)</summary><textarea id="rz-diag" rows="9" readonly></textarea></details>
        <p id="rz-erkl" style="margin:8px 0 0;color:#555"></p>
      </div>`;
    document.body.appendChild(box);
    q('.rz-close').onclick = () => (box.style.display = 'none');
    q('#rz-start').onclick = () => starten('punkte');
    q('#rz-start-t').onclick = () => starten('truppen');
    q('#rz-ziel').onchange = renderTabelle;
    q('#rz-stamm').onchange = renderTabelle;
    q('#rz-histloesch').onclick = () => {
      try { localStorage.removeItem(HKEY); setStatus('Gespeicherte Altwerte gelöscht.'); } catch (x) { setStatus('Löschen nicht möglich.', true); }
    };
    q('#rz-bbbtn').onclick = () => {
      const w = q('#rz-bbwrap'); w.style.display = 'block'; q('#rz-bb').value = bbCode();
    };
    q('#rz-pngbtn').onclick = () => { q('#rz-bildstatus').textContent = ''; bildSpeichern(); };
    q('#rz-pngcopy').onclick = () => { q('#rz-bildstatus').textContent = ''; bildKopieren(); };
    q('#rz-copy').onclick = () => { kopieren(q('#rz-bb').value); };
    q('#rz-csvbtn').onclick = () => download(`${lbl().datei}_${gd.world}_${ergebnis.modus}_${new Date().toISOString().slice(0, 10)}.csv`, csv());
    q('#rz-neu').onclick = () => { q('#rz-result').style.display = 'none'; q('#rz-setup').style.display = 'block'; q('#rz-status').textContent = ''; };
  }

  function open() { bauen(); document.getElementById('rz-box').style.display = 'block'; }

  window.__rzAuswertung = { open };

  if (USERSCRIPT_MODE) {
    const b = document.createElement('button');
    b.textContent = 'Raubzug-Auswertung';
    b.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:99998;cursor:pointer';
    b.onclick = open;
    document.body.appendChild(b);
  } else {
    open();
  }
})();
