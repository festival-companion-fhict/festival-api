const { sql } = require('./db');

// Koppelt een ingelogde gebruiker (Easy Auth) aan een rij in dbo.gebruikers.
// Met een geldig token zet Azure de header x-ms-client-principal-id (vaste
// Entra-id) en x-ms-client-principal-name (inlognaam). Zonder token: anoniem.

const MAX_ENTRA_ID = 64; // NVARCHAR(64)

class OngeldigeGebruikerFout extends Error {}

// Maximale lengte van kolom naam, één keer opgevraagd en daarna onthouden.
// null = geen limiet (NVARCHAR(MAX)).
let naamLengtePromise;

function haalNaamLengte(pool) {
  if (!naamLengtePromise) {
    naamLengtePromise = pool
      .request()
      .query(
        `SELECT CHARACTER_MAXIMUM_LENGTH AS lengte
         FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = 'dbo' AND TABLE_NAME = 'gebruikers' AND COLUMN_NAME = 'naam'`
      )
      .then((result) => {
        const lengte = result.recordset[0]?.lengte;
        return Number.isInteger(lengte) && lengte > 0 ? lengte : null;
      })
      .catch((error) => {
        naamLengtePromise = undefined;
        throw error;
      });
  }
  return naamLengtePromise;
}

async function zoekGebruiker(pool, entraId) {
  const result = await pool
    .request()
    .input('entra_id', sql.NVarChar(MAX_ENTRA_ID), entraId)
    .query('SELECT id FROM dbo.gebruikers WHERE entra_id = @entra_id');
  return result.recordset[0]?.id ?? null;
}

// Geeft de gebruiker_id van de ingelogde gebruiker, of null als anoniem.
async function haalGebruikerId(request, pool) {
  const entraId = request.headers.get('x-ms-client-principal-id')?.trim();
  if (!entraId) {
    return null;
  }
  if (entraId.length > MAX_ENTRA_ID) {
    throw new OngeldigeGebruikerFout('Ongeldige gebruiker in het token.');
  }

  const bestaand = await zoekGebruiker(pool, entraId);
  if (bestaand !== null) {
    return bestaand;
  }

  let naam = request.headers.get('x-ms-client-principal-name')?.trim() || 'Onbekend';
  const maxNaam = await haalNaamLengte(pool);
  if (maxNaam !== null) {
    naam = naam.slice(0, maxNaam);
  }

  try {
    const result = await pool
      .request()
      .input('entra_id', sql.NVarChar(MAX_ENTRA_ID), entraId)
      .input('naam', sql.NVarChar(maxNaam ?? sql.MAX), naam)
      .query(
        `INSERT INTO dbo.gebruikers (entra_id, naam)
         OUTPUT INSERTED.id
         VALUES (@entra_id, @naam)`
      );
    return result.recordset[0].id;
  } catch (error) {
    // 2601/2627 = dubbele waarde in unieke index: een ander verzoek heeft
    // deze gebruiker net aangemaakt, dus opnieuw opzoeken.
    const foutnummer = error.number ?? error.originalError?.info?.number;
    if (foutnummer === 2601 || foutnummer === 2627) {
      const id = await zoekGebruiker(pool, entraId);
      if (id !== null) {
        return id;
      }
    }
    throw error;
  }
}

module.exports = { haalGebruikerId, OngeldigeGebruikerFout };
