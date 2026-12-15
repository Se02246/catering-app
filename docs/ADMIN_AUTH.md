# Autenticazione Admin Muse Catering (Passkey WebAuthn + Codice Email)

Questo documento descrive l'architettura, le variabili ambiente, la migrazione database, la matrice di protezione delle rotte e le procedure operative (primo accesso, recupero, invito, revoca e deploy) per il nuovo sistema di accesso amministratore di Muse Catering.

---

## 1. Architettura e Scelte di Sicurezza

| Componente | Scelta implementata | Motivazione |
|---|---|---|
| **Login primario** | **Passkey WebAuthn** (`@simplewebauthn/server` + `@simplewebauthn/browser`), discoverable credentials (`residentKey: 'required'`, `userVerification: 'required'`) | Resistente al phishing, nessuna password da ricordare o rubare, supporto Face ID / Touch ID / Windows Hello / QR smartphone. |
| **Challenge WebAuthn** | Monouso in PostgreSQL (`admin_webauthn_challenges`), **solo hash SHA-256 a riposo**, TTL 5 minuti, consumo atomico (`UPDATE ... WHERE used_at IS NULL`) | Previene replay e funziona anche in ambienti multi-istanza o dopo riavvii. |
| **Anti-clone Passkey** | Verifica `counter` di `@simplewebauthn/server` + controllo esplicito in difesa in profondità: se `(newCounter > 0 \|\| storedCounter > 0) && newCounter <= storedCounter`, accesso rifiutato (`401 PASSKEY_COUNTER_ANOMALY`) + evento `passkey_clone_suspected` in audit | Rileva copie hardware non autorizzate; consente comunque `0 -> 0` per passkey cloud sincronizzate (iCloud Keychain / Google Password Manager) secondo specifica WebAuthn. |
| **Codice Email** | 6 cifre crittografiche (`crypto.randomInt`), TTL 10 minuti, monouso, max 5 tentativi poi invalidato, **solo hash HMAC-SHA256 con salt per codice** (con `ADMIN_AUTH_SECRET`, o SHA-256 + salt per codice se assente), confronto timing-safe | Nessun segreto in chiaro nel DB; protezione da brute-force con rate limit (1/min, 5/ora per IP+email, 15/ora per IP) e blocco progressivo sui fallimenti. |
| **Anti-enumerazione** | `POST /api/auth/email-code/request` risponde sempre `200` con payload identico; per email sconosciute o disabilitate non parte nessuna email e viene applicato un floor temporale con jitter | Impedisce di scoprire quali email siano amministratori validi. |
| **Sessione dopo codice email** | Di default apre una **sessione limitata `passkey_setup` (15 minuti)** che consente solo di registrare una Passkey; completata la registrazione la sessione viene **ruotata** e promossa a `full` | Un'email compromessa da sola non può modificare dati o creare chiavi API senza lasciare una nuova Passkey registrata e tracciata. Se serve un'emergenza su dispositivo privo di WebAuthn esiste il break-glass env `ADMIN_EMAIL_CODE_ALLOW_FULL_SESSION=true` (disattivo di default). |
| **Sessioni server-side** | Token casuale 32 byte, **solo hash SHA-256 in `admin_sessions`**, cookie `muse_admin_session` (`HttpOnly`, `Secure` in HTTPS/prod, `SameSite=Lax`), durata assoluta **7 giorni** + **idle timeout 24 ore** | `SameSite=Lax` (invece di `Strict`) preserva i link dalle email di notifica recensioni (`/admin?tab=reviews`) bloccando comunque invii cross-site di mutazioni. |
| **Protezione CSRF** | **Synchronizer Token legato alla sessione** (`X-CSRF-Token` verificato timing-safe) + verifica `Origin`/`Referer` + `SameSite=Lax` + CORS allowlist (rimosso `origin: true` permissivo) | Difesa in profondità completa contro CSRF su tutte le mutazioni autenticate via cookie. |
| **Neon scale-to-zero** | `GET /api/auth/session` senza cookie `muse_admin_session` risponde `{ authenticated: false }` con **0 query al DB** | Evita che visite pubbliche al sito risveglino inutilmente il compute Neon. |
| **Compatibilità `/api/agent-keys` e `/api/bacheca/admin`** | Accettano **sessione cookie admin (+ CSRF su mutazioni)** per il pannello web **OPPURE** `Authorization: Bearer <ADMIN_API_TOKEN>` (timing-safe fail-closed invariato) per chiamate server-to-server | Il login web non restituisce più `ADMIN_API_TOKEN` né alcun token in `localStorage`, ma le integrazioni server-to-server continuano a funzionare invariate. |

---

## 2. Variabili Ambiente

### Obbligatorie in produzione
| Variabile | Esempio / Default | Descrizione |
|---|---|---|
| `ADMIN_EMAIL` | `sebastiano@esempio.it` | Email dell'amministratore proprietario iniziale (supporta anche più email separate da virgola). **Nessuna email è hardcoded nel codice**: il record `owner` viene creato automaticamente in `admin_users` alla prima richiesta codice o accesso legacy. |
| `EMAIL_USER` | *(già presente)* | Account SMTP Gmail usato per inviare i codici monouso a 6 cifre. |
| `EMAIL_PASS` | *(già presente)* | Password per app Gmail SMTP. |
| `ADMIN_AUTH_SECRET` | *(generare 32+ byte random hex)* | Segreto HMAC-SHA256 dedicato per l'hashing dei codici email. Generazione consigliata: `openssl rand -hex 32`. Se non impostata, deriva una chiave da `ADMIN_API_TOKEN` oppure usa SHA-256 con salt casuale per codice (con warning nei log). |

### Configurazione WebAuthn & Transizione
| Variabile | Default | Descrizione |
|---|---|---|
| `WEBAUTHN_RP_ID` | `musecatering.ordermaster.it` | Dominio Relying Party WebAuthn (senza protocollo né porta). In sviluppo locale: `localhost`. |
| `WEBAUTHN_ORIGIN` | `https://musecatering.ordermaster.it` | Origine/i consentite per WebAuthn e CORS (accetta lista separata da virgola, es. `https://musecatering.ordermaster.it`). In locale: `http://localhost:5173`. |
| `ADMIN_LEGACY_LOGIN` | `auto` | `auto`: il vecchio login username/password resta attivo **solo finché ci sono 0 Passkey registrate** e si disattiva automaticamente alla prima Passkey. Impostare `off` per disabilitarlo subito a prescindere. |
| `CORS_ALLOWED_ORIGINS` | *(vuoto)* | Eventuali origini extra consentite per CORS (separate da virgola), unite a `WEBAUTHN_ORIGIN`. |

### Opzionali (tuning sessioni / emergenza)
| Variabile | Default | Descrizione |
|---|---|---|
| `ADMIN_SESSION_TTL_HOURS` | `168` (7 giorni) | Durata massima assoluta della sessione admin. |
| `ADMIN_SESSION_IDLE_HOURS` | `24` | Scadenza per inattività della sessione admin. |
| `ADMIN_SETUP_SESSION_TTL_MINUTES` | `15` | Durata della sessione limitata `passkey_setup` dopo verifica codice email. |
| `ADMIN_EMAIL_CODE_ALLOW_FULL_SESSION` | `false` | **Solo break-glass di emergenza**: se `true`, il codice email apre direttamente una sessione piena senza obbligo di registrare una Passkey. Tenere `false` in produzione. |

---

## 3. Migrazione Database (`migrations/admin_auth.sql`)

La migrazione è **additiva e idempotente** (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`):
- Non modifica né elimina alcuna tabella esistente (`users`, `products`, `quotes`, ecc.).
- Non richiede estensioni PostgreSQL aggiuntive.
- Se il server viene avviato prima della migrazione, gli endpoint auth rispondono con `503 ADMIN_AUTH_SCHEMA_NOT_READY` senza far crashare il sito pubblico.

Tabelle create:
1. `admin_users`
2. `admin_passkeys`
3. `admin_login_codes`
4. `admin_sessions`
5. `admin_webauthn_challenges`
6. `admin_auth_audit`

### Applicazione sicura (prima o durante il deploy)
```bash
psql "$DATABASE_URL" -f migrations/admin_auth.sql
```
Oppure incolla il contenuto di `migrations/admin_auth.sql` nella console SQL di Neon.

---

## 4. Matrice Protezione Rotte

### Rotte protette da sessione admin (`requireAdminSession` + CSRF su mutazioni)
- **Products** (`server/routes/products.js`): `POST /`, `PUT /:id`, `DELETE /:id`, `POST /recalculate`, `POST /batch-update`
- **Caterings** (`server/routes/caterings.js`): `PUT /reorder`, `POST /`, `PUT /:id`, `DELETE /:id`, `POST /recalculate`, `POST /batch-update`
- **Settings** (`server/routes/settings.js`): `PUT /:key`
- **Reviews** (`server/routes/reviews.js`): `PUT /:id` (risposta/moderazione), `DELETE /:id`
- **Events** (`server/routes/events.js`): `POST /`, `PUT /reorder`, `PUT /:id`, `DELETE /:id`
- **Vehicles** (`server/routes/vehicles.js`): **tutte** (`GET /`, `POST /ai-analyze`, `POST /`, `PUT /:id/set-default`, `DELETE /:id`) — usate esclusivamente da `DeliveryCalculatorModal` nel pannello admin
- **Quotes** (`server/routes/quotes.js`): `GET /` (lista completa preventivi), `GET /ai-models`, `PUT /:id`, `DELETE /:id`, `POST /:id/mark-synced`, `POST /calculate-delivery`
- **Debug** (`server/index.js`): `GET /api/debug` (inoltre rimuove `cookie` e `authorization` dall'output)
- **Admin Security** (`server/admin-auth/routes.js`): `GET /api/auth/security/overview`, `POST /api/auth/admins/invite`, `POST /api/auth/admins/:id/disable`, `DELETE /api/auth/passkeys/:id`, `DELETE /api/auth/sessions/:id`, `POST /api/auth/sessions/revoke-all`
- **Agent Keys & Bacheca Admin**: `requireAdminSession` via cookie (+ CSRF su mutazioni) **OPPURE** `Authorization: Bearer <ADMIN_API_TOKEN>` fail-closed

### Rotte lasciate pubbliche (e motivazione)
- `GET /api/products`, `GET /api/caterings`, `GET /api/settings/:key`, `GET /api/events`, `GET /api/events/slug/:slug` — catalogo, home, pacchetti condivisi, eventi e lotteria pubblici.
- `GET /api/reviews` — pubblico per home e pagina recensioni; **miglioramento applicato**: il campo `author_email` viene rimosso dalla risposta per gli utenti non autenticati ed esposto solo ad admin autenticati.
- `POST /api/reviews`, `POST /api/reviews/:id/vote` — invio recensioni e voti utili dei clienti.
- `POST /api/quotes`, `POST /api/quotes/ai-thoughts`, `POST /api/quotes/ai-generate` — preventivatore pubblico clienti (`QuoteBuilder.jsx`).
- `GET /api/quotes/:id`, `GET /api/quotes/menu/:menuId` — link preventivo e menu digitale condivisi con i clienti (`SharedQuote.jsx`).
- `GET /api/health`, `GET /api/health/db`, `GET /api/bacheca/health`, `GET /api/bacheca/signal/:signal_token` — health check e sentinella bacheca.
- `/api/agent/*` e `/api/bacheca/*` partecipanti — autenticati tramite le rispettive chiavi API Bearer (`mck_live_*`, `bmk_live_*`).

---

## 5. Procedure Operative

### A. Deploy (Coolify / Docker / Server)
1. **Imposta le variabili ambiente** su Coolify/server:
   - `ADMIN_EMAIL` (es. email di Sebastiano)
   - `ADMIN_AUTH_SECRET` (es. output di `openssl rand -hex 32`)
   - `WEBAUTHN_RP_ID=musecatering.ordermaster.it`
   - `WEBAUTHN_ORIGIN=https://musecatering.ordermaster.it`
   - Verifica che `EMAIL_USER`, `EMAIL_PASS` e `ADMIN_API_TOKEN` siano presenti.
   - `ADMIN_LEGACY_LOGIN=auto` (default, consigliato per transizione senza rischi).
2. **Applica la migrazione SQL** sul DB Neon:
   ```bash
   psql "$DATABASE_URL" -f migrations/admin_auth.sql
   ```
3. **Installa le nuove dipendenze e builda**:
   - In Docker/Coolify il `Dockerfile` esegue automaticamente `npm install` (che installa `@simplewebauthn/server` e `@simplewebauthn/browser`) e `npm run build`.
   - Su deploy manuale: `npm install && npm run build`, poi riavvia il server Node.

### B. Primo accesso di Sebastiano (passo passo)
**Percorso consigliato (Codice Email -> Passkey, senza mai usare la vecchia password):**
1. Apri `https://musecatering.ordermaster.it/login` dal tuo iPhone/Mac/PC.
2. Seleziona la scheda **Codice Email**.
3. Inserisci l'indirizzo configurato in `ADMIN_EMAIL` e premi **Invia codice monouso**.
4. Apri l'email ricevuta (valida 10 minuti) e inserisci il codice a 6 cifre.
5. Si aprirà la schermata **Configura la tua Passkey**: inserisci un nome per il dispositivo (es. `iPhone Sebastiano`) e premi **Registra Passkey e Accedi**.
6. Conferma con Face ID / Touch ID / PIN.
7. Verrai autenticato nel pannello `/admin`. Da questo momento:
   - Il vecchio login con password legacy è **disattivato automaticamente**.
   - Vai su **Menu -> Sicurezza** e registra una **seconda Passkey di backup** su un altro dispositivo (es. Mac o PC).

**Percorso alternativo di transizione (se SMTP non fosse momentaneamente pronto):**
1. Finché ci sono `0` passkey registrate e `ADMIN_LEGACY_LOGIN` non è `off`, nella pagina `/login` appare in basso il link *"Accesso temporaneo con password"*.
2. Accedi con le vecchie credenziali: verrai indirizzato a `/admin?tab=security`.
3. Registra subito una Passkey: il login password verrà disattivato all'istante.

### C. Come non restare mai chiusi fuori (Recupero)
- Anche se perdi tutti i dispositivi con Passkey, la scheda **Codice Email** su `/login` resta sempre disponibile per `ADMIN_EMAIL` (e per qualsiasi altro admin attivo).
- Inserisci la tua email -> ricevi il codice a 6 cifre -> verifica -> registra una nuova Passkey sul nuovo dispositivo -> accedi al pannello e revoca la Passkey del dispositivo smarrito dalla sezione **Sicurezza**.

### D. Invitare un nuovo amministratore (es. Barbara)
1. Accedi al pannello `/admin` -> **Menu -> Sicurezza**.
2. Nella sezione **Amministratori**, inserisci l'email (e il nome opzionale) e premi **Invita via Email**.
3. Il nuovo amministratore riceve un codice a 6 cifre (valido 10 minuti).
4. Apre `/login` -> **Codice Email** -> *"Ho già un codice"* -> inserisce email e codice -> registra la propria Passkey -> accede al pannello.

### E. Revoca di emergenza (dispositivo perso / sessione sospetta)
1. Apri **Menu -> Sicurezza**.
2. Revoca la Passkey compromessa dalla lista **Passkey WebAuthn**.
3. Premi **Disconnetti altri dispositivi** (o **Revoca tutte**).
4. Se necessario disabilitare un altro admin, premi **Disabilita** accanto al suo account: verranno revocate all'istante tutte le sue passkey, sessioni e codici attivi.
5. Controlla il **Registro Audit Accessi** per verificare eventuali tentativi anomali.
