const { app } = require('@azure/functions');
const { getPool, sql } = require('../db');

// Timer, elke 5 minuten één minuut vóór de telling (xx:04, xx:09, ...).
// Alleen actief als SIMULATIE_AAN = "true". Maakt 300-500 nep-pings op basis
// van welke optredens op festivalzaterdag (28 juni 2025) nu bezig zouden zijn,
// en stuurt ze in één keer naar POST {SIMULATIE_URL}/pings.

const FESTIVALZATERDAG = '2025-06-28';
const ZATERDAGNACHT = '2025-06-29'; // sets na middernacht horen nog bij zaterdag
const MIN_PINGS = 300;
const MAX_PINGS = 500;
const GEWICHT_OPTREDEN = 3;
const DEEL_BUITEN_ZONES = 0.1;

const tweeCijfers = (n) => String(n).padStart(2, '0');

// Huidige kloktijd in Nederland, verplaatst naar de festivalzaterdag.
function festivalMoment() {
  const delen = new Intl.DateTimeFormat('nl-NL', {
    timeZone: 'Europe/Amsterdam',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const uur = Number(delen.find((d) => d.type === 'hour').value);
  const minuut = Number(delen.find((d) => d.type === 'minute').value);
  const datum = uur < 6 ? ZATERDAGNACHT : FESTIVALZATERDAG;
  return `${datum}T${tweeCijfers(uur)}:${tweeCijfers(minuut)}:00`;
}

const willekeurig = (min, max) => min + Math.random() * (max - min);
const afronden = (getal) => Number(getal.toFixed(6));

function puntInZone(zone) {
  return {
    lat: afronden(willekeurig(zone.y_min, zone.y_max)),
    lon: afronden(willekeurig(zone.x_min, zone.x_max)),
  };
}

function ligtInEenZone(zones, punt) {
  return zones.some(
    (z) =>
      punt.lon >= z.x_min && punt.lon <= z.x_max && punt.lat >= z.y_min && punt.lat <= z.y_max
  );
}

// Willekeurig punt op het terrein (binnen de omtrek van alle zones), maar niet in een zone.
function puntBuitenZones(zones) {
  const terrein = {
    x_min: Math.min(...zones.map((z) => z.x_min)),
    x_max: Math.max(...zones.map((z) => z.x_max)),
    y_min: Math.min(...zones.map((z) => z.y_min)),
    y_max: Math.max(...zones.map((z) => z.y_max)),
  };
  let punt = puntInZone(terrein);
  for (let poging = 0; poging < 50 && ligtInEenZone(zones, punt); poging++) {
    punt = puntInZone(terrein);
  }
  return punt;
}

// Verdeelt een aantal naar gewicht (largest remainder), zodat de som klopt.
function verdeel(aantal, gewichten) {
  const som = gewichten.reduce((a, b) => a + b, 0);
  if (som === 0) return gewichten.map(() => 0);
  const exact = gewichten.map((g) => (aantal * g) / som);
  const verdeling = exact.map(Math.floor);
  const rest = aantal - verdeling.reduce((a, b) => a + b, 0);
  exact
    .map((waarde, i) => ({ i, over: waarde - verdeling[i] }))
    .sort((a, b) => b.over - a.over)
    .slice(0, rest)
    .forEach(({ i }) => verdeling[i]++);
  return verdeling;
}

app.timer('simulatie', {
  schedule: '0 4-59/5 * * * *',
  handler: async (timer, context) => {
    if (process.env.SIMULATIE_AAN !== 'true') {
      context.log('Simulatie staat uit (SIMULATIE_AAN is niet "true").');
      return;
    }
    const basisUrl = process.env.SIMULATIE_URL;
    if (!basisUrl) {
      context.error('Simulatie: SIMULATIE_URL ontbreekt.');
      return;
    }

    try {
      const moment = festivalMoment();
      const pool = await getPool(context);
      const zones = (
        await pool
          .request()
          .input('moment', sql.NVarChar(19), moment)
          .query(
            `DECLARE @m DATETIME2 = CAST(@moment AS DATETIME2);
             SELECT z.id, z.naam, z.capaciteit, z.x_min, z.x_max, z.y_min, z.y_max,
                    CASE WHEN EXISTS (
                      SELECT 1
                      FROM dbo.optredens o
                      JOIN dbo.podia p ON p.id = o.podium_id
                      WHERE p.naam = z.naam
                        AND o.starttijd <= @m
                        AND o.eindtijd > @m
                    ) THEN 1 ELSE 0 END AS optreden
             FROM dbo.zones z
             ORDER BY z.id`
          )
      ).recordset;

      if (zones.length === 0) {
        context.warn('Simulatie: geen zones gevonden.');
        return;
      }

      // Meer zones met een optreden = meer mensen, met wat ruis.
      const actief = zones.filter((z) => z.optreden === 1);
      const ruis = Math.round(willekeurig(-20, 20));
      const totaal = Math.min(
        MAX_PINGS,
        Math.max(
          MIN_PINGS,
          Math.round(MIN_PINGS + (MAX_PINGS - MIN_PINGS) * (actief.length / zones.length)) + ruis
        )
      );
      const buiten = Math.round(totaal * DEEL_BUITEN_ZONES);
      const gewichten = zones.map((z) => z.capaciteit * (z.optreden === 1 ? GEWICHT_OPTREDEN : 1));
      const verdeling = verdeel(totaal - buiten, gewichten);

      const pings = [];
      zones.forEach((zone, i) => {
        for (let n = 0; n < verdeling[i]; n++) pings.push(puntInZone(zone));
      });
      for (let n = 0; n < buiten; n++) pings.push(puntBuitenZones(zones));

      const antwoord = await fetch(`${basisUrl.replace(/\/+$/, '')}/pings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(pings),
        signal: AbortSignal.timeout(60000),
      });
      const tekst = await antwoord.text();
      if (!antwoord.ok) {
        throw new Error(`POST /pings gaf status ${antwoord.status}: ${tekst}`);
      }

      const perZone = zones.map((z, i) => `${z.naam}=${verdeling[i]}`).join(', ');
      context.log(
        `Simulatie ${moment}: ${pings.length} pings verstuurd (${buiten} buiten zones). ` +
          `Optreden bezig op: ${actief.map((z) => z.naam).join(', ') || 'geen'}. ` +
          `Per zone: ${perZone}. Antwoord: ${tekst}`
      );
    } catch (error) {
      context.error('Fout in simulatie:', error);
      throw error;
    }
  },
});
