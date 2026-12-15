# Passerelle WhatsApp — Bamboo Connect

Service Node.js (Baileys) qui connecte les comptes WhatsApp Business de Bamboo par QR code et
synchronise messages, contacts et pièces jointes avec l'application Bamboo Connect.

L'application ne peut pas héberger cette passerelle : WhatsApp Web exige un processus Node
persistant avec un système de fichiers pour conserver la session. Ce service doit donc tourner
en continu chez un hébergeur (Render, Railway, Fly.io, VPS…), puis ses deux valeurs être copiées
dans les secrets de l'application.

## 1. Déployer

```bash
cd bridge
npm install
cp .env.example .env      # puis renseigner les valeurs
npm start
```

Sur Render / Railway / Fly.io : créez un « Web Service » depuis ce dossier, commande `npm start`,
et ajoutez un disque persistant monté sur `/data` avec `SESSION_DIR=/data/sessions` (sinon les
sessions WhatsApp sont perdues à chaque redéploiement et il faut rescanner le QR code).

## 2. Variables d'environnement

| Variable          | Rôle                                                                  |
| ----------------- | --------------------------------------------------------------------- |
| `PORT`            | Port HTTP du service (fourni par l'hébergeur).                        |
| `BRIDGE_SECRET`   | Secret partagé : signe les appels **application → passerelle**.       |
| `WEBHOOK_SECRET`  | Secret partagé : signe les appels **passerelle → application**.       |
| `APP_BASE_URL`    | URL publique de l'application (ex. `https://mon-app.base44.app`).     |
| `SESSION_DIR`     | Dossier de persistance des sessions (défaut `./sessions`).            |

Générez les deux secrets avec `openssl rand -hex 32` (ou `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).
`BRIDGE_SECRET` et `WEBHOOK_SECRET` doivent être **différents**.

## 3. Secrets côté application

Dans Bamboo Connect (Dashboard → Secrets), créez exactement :

- `WHATSAPP_BRIDGE_URL` = URL publique du service déployé, sans slash final
- `WHATSAPP_BRIDGE_SECRET` = valeur de `BRIDGE_SECRET`
- `WHATSAPP_WEBHOOK_SECRET` = valeur de `WEBHOOK_SECRET`

Publiez ensuite l'application : WhatsApp n'envoie les événements qu'à l'URL publique
`https://<votre-app>/api/public-routes/whatsapp-webhook`, qui n'existe qu'une fois publiée.

## 4. Vérifier

- `GET https://<bridge>/health` → `{ "ok": true, "sessions": 0 }`
- Dans l'application : Comptes WhatsApp → « Connecter » → le QR code s'affiche → scannez avec
  le téléphone du compte Bamboo (WhatsApp → Appareils connectés → Connecter un appareil).
- Le statut passe à « Connecté » et les conversations entrantes arrivent dans la boîte de réception.

## 5. Contrat d'API (signé en HMAC-SHA256)

Application → passerelle, en-têtes `x-bamboo-timestamp` et `x-bamboo-signature`
(= HMAC(`BRIDGE_SECRET`, `timestamp + "." + corps`)) :

- `GET /health` → `{ ok, version, sessions }`
- `POST /sessions` `{ reference, label }` → `{ sessionId, qr, status }`
- `GET /sessions/:id` → `{ status, statusDetail, phoneNumber, displayName, profilePictureUrl, qr }`
- `DELETE /sessions/:id`
- `POST /sessions/:id/messages` `{ to, text, mediaUrl, mediaName }` → `{ messageId }`

Passerelle → application, en-tête `x-bamboo-signature` (= HMAC(`WEBHOOK_SECRET`, corps)) :

- `POST /api/public-routes/whatsapp-webhook` `{ event, sessionId, data }` avec
  `event` ∈ `session.status`, `message.received`, `message.status`
- `POST /api/public-routes/whatsapp-media` (multipart, champ `file`) → `{ file_url }`

## Limites connues

- Conversations individuelles uniquement : les groupes WhatsApp sont ignorés.
- L'historique n'est pas importé (WhatsApp ne le permet pas via QR) : seuls les messages reçus
  après la connexion sont synchronisés.
- Un seul scan par compte : le téléphone doit rester connecté à Internet, comme WhatsApp Web.
