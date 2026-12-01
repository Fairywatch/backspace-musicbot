# 🎵 Bot musique pour Backspace

Un bot qu'on ajoute à un serveur [Backspace](https://github.com/TheZwiss/backspace) (l'alternative à Discord) :
il rejoint le salon vocal et joue des titres, albums ou playlists, à partir de **liens Spotify**,
de **liens YouTube / SoundCloud**, ou d'une simple **recherche**.

```
!play https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M
!play stromae alors on danse
!skip   !pause   !queue   !volume 30   !stop
```

> **Comment ça marche avec Spotify ?** Spotify n'autorise pas les bots à diffuser sa musique.
> Le bot lit donc seulement les **infos publiques** d'un lien Spotify (titre, artiste, liste des morceaux)
> puis joue le morceau correspondant depuis **YouTube Music**. Ton compte Spotify n'est jamais utilisé :
> aucun risque pour lui, et pas besoin de clé API.

---

## 1. Installer (une seule fois)

Sur ton PC Windows, il faut **Node.js 22.9 ou plus**, **ffmpeg** et **yt-dlp** (déjà installés ici).
Sinon, dans un terminal :

```powershell
winget install OpenJS.NodeJS.LTS Gyan.FFmpeg yt-dlp.yt-dlp
```

Puis, dans ce dossier :

```powershell
npm install
```

## 2. Créer le compte du bot

Backspace n'a pas de « comptes bot » comme Discord : le bot utilise un **compte normal**, rien qu'à lui.

1. Ouvre le fichier **`.env`** et choisis un mot de passe pour le bot (8 caractères minimum) :
   ```
   BOT_USERNAME=musicbot
   BOT_PASSWORD=un-mot-de-passe-solide
   ```
2. Les inscriptions sont fermées sur le serveur : demande à l'admin (ton ami) une **invitation au serveur**
   (dans les paramètres d'administration de l'instance, section *Inscriptions / Registration*). Il t'envoie un lien du genre
   `https://chat.exemple.fr/register?invite=XXXXXXXX`.
3. Crée le compte du bot avec ce lien :
   ```powershell
   npm run setup -- "https://chat.exemple.fr/register?invite=XXXXXXXX"
   ```
4. Dans Backspace, fais *clic droit sur ton espace → Inviter des personnes (Invite People)* et copie le lien
   (`https://chat.exemple.fr/join/xxxx`), puis :
   ```powershell
   npm run setup -- "https://chat.exemple.fr/join/xxxx"
   ```
5. Vérifie que le bot a les droits **Voir les salons, Envoyer des messages, Se connecter, Parler**
   (c'est le cas par défaut avec le rôle @everyone).

## 3. Vérifier puis lancer

```powershell
npm run check   # teste yt-dlp, ffmpeg, Spotify, le compte et le vocal
npm start       # lance le bot (Ctrl+C pour l'arrêter)
```

Tu peux aussi double-cliquer sur **`demarrer.bat`**.

Ensuite, va dans un salon vocal, puis tape `!play …` dans un salon texte. 🎶

## Commandes

| Commande | Effet |
|---|---|
| `!play <lien ou recherche>` (`!p`) | Joue un titre, un album, une playlist ou un artiste Spotify, une vidéo ou playlist YouTube, un son SoundCloud… ou cherche sur YouTube |
| `!skip` (`!s`) | Passe au titre suivant |
| `!pause` / `!resume` | Pause / reprise |
| `!queue [page]` (`!q`) | Affiche la file d'attente |
| `!np` | Titre en cours |
| `!volume <0-100>` (`!vol`) | Règle le volume |
| `!shuffle` | Mélange la file |
| `!loop [off\|titre\|file]` | Répète le titre ou toute la file |
| `!remove <n°>` | Retire un titre de la file |
| `!clear` | Vide la file (le titre en cours continue) |
| `!stop` | Arrête tout et quitte le vocal |
| `!son` | Mesure la qualité du son envoyé (débit réel, stéréo, pertes réseau) |
| `!help` | Liste des commandes |

Alias français : `!jouer`, `!suivant`, `!reprendre`, `!file`, `!melanger`, `!boucle`, `!retirer`, `!vider`, `!quitter`, `!aide`.

Pour contrôler la musique (skip, pause…), il faut être dans le même salon vocal que le bot.
Le bot part tout seul après 3 min sans musique, ou 1 min seul dans le salon (réglable dans `.env`).

---

## Installer le bot sur le serveur de ton ami (24 h/24)

Sur ton PC, le bot ne tourne que quand ton PC est allumé. Pour qu'il soit toujours là,
on le met sur la machine qui héberge Backspace.

À chaque modification envoyée sur GitHub, GitHub fabrique tout seul l'image Docker du bot
(`ghcr.io/fairywatch/backspace-musicbot:latest`, onglet *Actions* du dépôt). Le serveur n'a qu'à la télécharger.
Machines acceptées : Linux x86_64 ou ARM 64 bits (ex. Raspberry Pi 4/5 avec un système 64 bits).

### Avec Portainer

1. *Stacks → Add stack*, nom `musicbot`, puis au choix :
   - *Repository* : URL `https://github.com/Fairywatch/backspace-musicbot`, *Compose path* `docker-compose.yml` ;
   - ou *Web editor* : colle le contenu de [`docker-compose.yml`](docker-compose.yml).
2. *Environment variables* : ajoute `BACKSPACE_URL`, `BOT_USERNAME` et `BOT_PASSWORD` (les valeurs de ton `.env`).
   Pas besoin de fichier `.env` sur le serveur.
3. *Deploy the stack*.

**Mettre à jour** : *Stacks → musicbot → Update the stack* (ou *Pull and redeploy* avec *Repository*).
La dernière image est retéléchargée.

⚠️ S'il existe déjà une ancienne stack du bot, supprime-la d'abord : sinon le nom de conteneur
`backspace-musicbot` est déjà pris, et deux bots se connecteraient avec le même compte.

<details>
<summary>Mises à jour 100 % automatiques (optionnel)</summary>

Il faut que le Portainer soit joignable depuis Internet.

1. Crée la stack avec *Repository* (voir ci-dessus).
2. Active *GitOps updates*, mécanisme *Webhook*, et copie l'URL du webhook.
3. Sur GitHub : *Settings → Secrets and variables → Actions → New repository secret*,
   nom `PORTAINER_WEBHOOK`, valeur = l'URL copiée.

Ensuite, dès que GitHub a fini de fabriquer une nouvelle image, il prévient Portainer, qui redéploie le bot.
</details>

### Sans Portainer (Docker en ligne de commande)

```bash
git clone https://github.com/Fairywatch/backspace-musicbot.git
cd backspace-musicbot
cp .env.example .env          # puis remplis-le
docker compose up -d
docker compose logs -f        # pour voir ce que fait le bot (Ctrl+C pour quitter les logs)
```

**Mettre à jour** : `git pull && docker compose up -d` (la dernière image est retéléchargée).

Le bot redémarre tout seul avec le serveur (`restart: unless-stopped`) et met yt-dlp à jour à chaque démarrage.

⚠️ Le bot ne peut être que dans **un seul salon vocal à la fois** (règle de Backspace : une connexion
vocale par compte). N'utilise donc pas le compte du bot ailleurs en même temps.

---

## Problèmes fréquents

- **« Il manque BOT_PASSWORD »** : remplis le fichier `.env`.
- **« Connexion refusée par Backspace (401) »** : mauvais identifiant ou mot de passe dans `.env`.
- **« YouTube demande une vérification anti-bot »** : ça arrive surtout depuis un serveur. Il faut donner au bot
  des cookies YouTube : voir [Cookies YouTube](#cookies-youtube) ci-dessous.
- **Un titre ne se lance plus du tout** : YouTube change souvent, il faut mettre yt-dlp à jour :
  `winget upgrade yt-dlp.yt-dlp` sur Windows ; avec Docker, redémarre simplement le conteneur.
- **Le bot rejoint le vocal mais on n'entend rien** : vérifie qu'il a le droit **Parler** dans ce salon.
  S'il tourne sur la même machine que Backspace, essaie d'ajouter `network_mode: host` dans `docker-compose.yml`.
- **Mauvaise version d'un titre Spotify** : le bot prend le premier résultat YouTube Music pour
  « artiste + titre ». Colle directement un lien YouTube si tu veux une version précise.
- **Playlist Spotify incomplète** : le bot importe au maximum `MAX_PLAYLIST_TRACKS` titres (100 par défaut),
  et Spotify peut en montrer moins pour les très grosses playlists. Les playlists privées ne sont pas lisibles :
  rends-la publique.
- Pour plus de détails dans la console : lance avec la variable `DEBUG=1`.

## Cookies YouTube

À faire **seulement** si le bot affiche « YouTube demande une vérification anti-bot ».
Un fichier de cookies donne accès au compte Google qui l'a créé : utilise un **compte Google secondaire**,
envoie le fichier en privé, et ne le mets jamais sur GitHub (il est exclu automatiquement).

**1. Exporter les cookies** (depuis n'importe quel PC, pas forcément le serveur) :

1. Installe l'extension « Get cookies.txt LOCALLY » et autorise-la en navigation privée.
2. Ouvre une fenêtre de navigation privée et connecte-toi à YouTube avec le compte secondaire.
3. Ouvre un nouvel onglet, ferme celui de YouTube, puis va sur `https://www.youtube.com/robots.txt`.
4. Exporte les cookies de youtube.com avec l'extension (format Netscape) : tu obtiens `cookies.txt`.
5. Ferme la fenêtre privée tout de suite, sans retourner sur YouTube : sinon YouTube renouvelle
   les cookies et ceux du fichier ne marchent plus.

**2. Les donner au bot** :

- **Sur un PC** : dépose `cookies.txt` dans le dossier du bot et relance-le. Il est détecté tout seul.
- **Sur le serveur** : copie `cookies.txt` sur le serveur, par exemple dans `/opt/musicbot/cookies.txt`
  (lisible par tous : `chmod 644`). Dans la stack, décommente les 2 dernières lignes et mets ce chemin :
  ```yaml
      volumes:
        - /opt/musicbot/cookies.txt:/app/cookies.txt:ro
  ```
  puis *Update the stack*. Au démarrage, les logs du bot affichent « Cookies YouTube utilisés ».

Quand les cookies expirent, le bot le dit (« … malgré les cookies : ils ont sans doute expiré ») :
refais l'étape 1, remplace le fichier et redémarre le bot.

## Organisation du code

| Fichier | Rôle |
|---|---|
| `src/index.js` | Démarrage : vérifie les outils, connecte le bot, branche les événements |
| `src/backspace.js` | Client Backspace : connexion, WebSocket, salons vocaux, envoi de messages |
| `src/player.js` | Lecteur : file d'attente, connexion LiveKit (le vocal de Backspace), ffmpeg, volume |
| `src/commands.js` | Les commandes `!play`, `!skip`… |
| `src/resolve.js` | Transforme un lien ou une recherche en liste de titres |
| `src/track.js` | Un titre : recherche YouTube + pré-chargement du son |
| `src/sources/spotify.js` | Lecture des liens Spotify publics |
| `src/sources/ytdlp.js` | Recherche et téléchargement via yt-dlp |
| `src/check.js`, `src/setup.js` | `npm run check` et `npm run setup` |

Ce bot est prévu pour un usage privé entre amis. Télécharger le son de YouTube n'est pas autorisé par
les conditions d'utilisation de YouTube : à utiliser en connaissance de cause.
