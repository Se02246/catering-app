# Catering App

Applicazione web per la gestione di servizi di catering, preventivi personalizzati e amministrazione prodotti.

## Setup Locale

### Prerequisiti
- Node.js (v18+)
- PostgreSQL (o accesso a Neon DB)

### Installazione
1.  Clona il repository.
2.  Installa le dipendenze:
    ```bash
    npm install
    ```

### Configurazione Database
1.  Crea un file `.env` nella root (copia da `.env.example` se presente):
    ```env
    DATABASE_URL=postgres://user:password@host/dbname?sslmode=require
    PORT=3000
    ```
2.  Inizializza il database eseguendo lo script SQL:
    Se hai `psql` installato:
    ```bash
    psql "tua-stringa-di-connessione" -f server/init.sql
    ```
    Oppure esegui i comandi contenuti in `server/init.sql` nella console SQL del tuo provider (es. Neon Console).

### Avvio Sviluppo
1.  Avvia il Backend:
    ```bash
    npm run dev:server
    ```
2.  Avvia il Frontend (in un altro terminale):
    ```bash
    npm run dev
    ```

## Funzionalità
- **Admin**: Accesso sicuro con Passkey WebAuthn e codice monouso via email (sessioni cookie `HttpOnly`, CSRF, audit log), Gestione Prodotti, Creazione Pacchetti, Preventivi, Eventi, Recensioni, API Agent, Bacheca e Sicurezza.
- **Cliente**: Visualizzazione Menu, Creazione Preventivo, Export PDF.

## Sicurezza e Autenticazione Admin
La documentazione completa per configurazione variabili ambiente (`ADMIN_EMAIL`, `ADMIN_AUTH_SECRET`, `WEBAUTHN_RP_ID`, `WEBAUTHN_ORIGIN`, `ADMIN_LEGACY_LOGIN`), migrazione `migrations/admin_auth.sql`, primo accesso, recupero, inviti e revoche si trova in [docs/ADMIN_AUTH.md](docs/ADMIN_AUTH.md).

### Test Backend
```bash
npm run test:admin-auth
npm run test:agent
npm run test:bacheca
```

## Deployment (Vercel)
Il progetto è configurato per il deployment su Vercel.
1.  Installa Vercel CLI o collega il repository GitHub a Vercel.
2.  Assicurati che le variabili d'ambiente (es. `DATABASE_URL`) siano configurate nel progetto Vercel.
3.  Deploya con `vercel` o tramite push su GitHub.
