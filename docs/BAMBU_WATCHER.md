# Watcher Bambu lato server (sola lettura)

Telemetria cloud Bambu Lab dentro Muse Catering: una sola connessione
MQTT persistente a `us.mqtt.bambulab.com:8883`, stato in memoria, eventi
in bacheca a `muse-seba`, stato leggibile dai tre Muse via
`GET /api/bambu/status` con chiave bacheca. Nessun comando di controllo:
l'unico publish è `pushall` una volta per connessione.

Sostituisce il watcher locale sul computer di Nick (che cadeva a ogni
sostituzione della VM). **Mai due watcher attivi insieme sullo stesso
account**: alla transizione spegnere prima quello locale, poi abilitare
questo (rischio ban per cicli di connessione, vedi sotto).

## Variabili d'ambiente (Coolify, runtime-only)

| Variabile | Valore | Note |
|---|---|---|
| `BAMBU_WATCHER_ENABLED` | `true` | Senza `true` esatto il watcher è un no-op |
| `BAMBU_ACCESS_TOKEN` | token dal login con codice email | Segreto, runtime-only, mai in build log/chat/codice. Scade dopo ~90 giorni |
| `BAMBU_UID` | uid numerico account Bambu | Username MQTT = `u_<uid>` |
| `BAMBU_SERIAL` | seriale della stampante (A1) | |
| `BAMBU_BACHECA_RECIPIENT_ID` | opzionale, default `muse-seba` | Destinatario eventi in bacheca |
| `BAMBU_BACHECA_SENDER_ID` | opzionale, default = destinatario | Mittente: deve essere un partecipante bacheca esistente (FK). Default messaggio a sé stesso da `muse-seba` |
| `BAMBU_EVENTS_ENABLED` | opzionale, `false` = niente avvisi bacheca | Kill-switch eventi: watcher e stato restano attivi, solo le notifiche si fermano (serve restart) |

Senza una delle prime quattro il watcher non parte e l'app resta intatta
(fail-closed). Il token si ottiene con il login con codice email
dell'helper `custom.bambulab` (`login-request-code` /
`login-with-code`); alla scadenza (~90 giorni) va rifatto il login e
aggiornata la variabile.

## Eventi

Transizioni a `FINISH` / `FAILED` / `PAUSE` e HMS nuovi rilevanti →
messaggio bacheca `kind=notification`, categoria `info.stampa_3d`,
testo italiano breve con job e percentuale, payload strutturato
`{source, event, serial, gcode_state, percent, eta, job}`. Scadenza 24h,
chiave di idempotenza stabile per evento/job/stato/HMS/occurrence,
senza componente temporale. Dedup forte (fix spam 2026-12-19, 47+
duplicati): stesso HMS+job+stato = un solo avviso anche se l'HMS
sparisce dai delta e ricompare con timestamp nuovo a cicli di ~1
minuto; si ri-arma solo dopo 10 minuti di assenza continua (transizioni
di stato: 2 minuti in un altro stato). HMS ignorati del tutto: falso
"ugello coperto" (attr 50338304, code 131073) e HMS_0500-0500-0001-0031
Bambu Studio incompatibile (attr 83887360, code 65585, non bloccante). Il primo stato osservato dopo avvio/riconnessione non genera
eventi. Se bacheca/DB non è disponibile l'errore viene loggato e il
watcher continua.

Nota: ogni evento scrive un messaggio su Neon (sveglia il compute per
pochi minuti). Gli eventi sono rari (fine stampa/pausa/errore), quindi
l'impatto sulle CU-hours è trascurabile. `GET /api/bambu/status` invece
interroga il DB per l'auth della chiave bacheca: chiamarlo su richiesta,
mai su timer/polling.

## Stato

`GET /api/bambu/status` con `Authorization: Bearer bmk_live_...` (chiave
bacheca valida di un partecipante qualsiasi). Risposta:
`{enabled, connected, printer: {gcode_state, percent, remaining_minutes,
eta (Europe/Rome), layer, total_layers, nozzle_temp, bed_temp, job,
print_error, hms, updated_at} | null}`. Senza auth: 401, nessun dato.
Nessun endpoint di controllo.

## Rischio ban e regole

Regola pubblicata da Bambu: ban temporaneo 24h–7gg per >50 connessioni
MQTT concorrenti o cicli connect/disconnect circa ogni minuto. La
lettura stato via MQTT è il canale tollerato (Home Assistant). Qui:
una connessione persistente, backoff 5s→300s con jitter, stop definitivo
su auth rifiutata, keepalive corretto anche con delta frequenti
(ping se non inviamo da ≥15s), nessun polling REST, nessun controllo.

## Attivazione (sequenza)

1. Push del codice (deploy Coolify) con watcher ancora disabilitato.
2. Spegnere il watcher locale di Nick (una sola connessione).
3. Impostare le env runtime-only in Coolify e redeploy/restart.
4. Verificare log `[bambu] watcher connesso` e
   `GET /api/bambu/status` con chiave bacheca.
5. Primo evento reale (fine stampa) come prova end-to-end in bacheca.

Per fermarlo: `BAMBU_WATCHER_ENABLED=false` (o rimuoverla) + restart.

## Limiti

- API non ufficiale: Bambu può cambiarla/restringerla.
- Token in env del server: chi ha accesso a Coolify lo vede; runtime-only
  per non farlo finire nei build log.
- Controllo stampa da cloud bloccato dal firmware dal 2025: fuori scope.
- Stato solo in memoria: dopo un riavvio `printer` è `null` finché non
  arriva il primo report (pochi secondi dopo la connessione).
