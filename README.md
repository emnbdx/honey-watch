# Honey Watch

Un honeypot attrape-tout sur Raspberry Pi et un dashboard en 3D : une île au soleil couchant,
une maison gardée par un phare, et chaque attaque devient un zombie qui sort de la mer et
marche vers la maison.

```
                 chez toi                                  hébergé ailleurs
Internet ──▶ sonde (Raspberry Pi) ──HTTPS + clé de sonde──▶ serveur ──▶ navigateur
             glutton, tous les ports                        api (SQLite) + web
```

| Brique | Où | Rôle | Techno |
|--------|----|------|--------|
| `sensor/` | chez chacun | [Glutton](https://github.com/mushorg/glutton) (MIT), non modifié : répond sur **tous** les ports TCP et UDP, reconnaît environ 80 protocoles, enregistre le reste tel quel, et envoie le tout au serveur. | Go, iptables TPROXY |
| `api/` | serveur | Comptes, sondes et leurs clés ; reçoit les événements, les classe, les stocke par compte, les diffuse en direct. | FastAPI, SQLite |
| `web/` | serveur | Le site : connexion, page « Sondes », dashboard. Termine le TLS et relaie `/api`. | Caddy, [three.js](https://threejs.org) (MIT, embarqué dans `web/static/vendor/`) |

Le parcours : créer un compte sur le site, copier la clé de sonde qu'il affiche, la donner au
setup du Raspberry Pi. Les attaques reçues par le Pi apparaissent alors sur l'île du compte.
Un compte peut avoir plusieurs sondes (10 au plus), chaque compte ne voit que les siennes.

## Le serveur

Une machine avec Docker, joignable par les sondes et par les navigateurs.

```sh
cp .env.example .env     # SITE_ADDRESS = le nom de domaine, HTTP_PORT=80, HTTPS_PORT=443
docker compose up -d --build
```

Avec un nom de domaine dans `SITE_ADDRESS`, Caddy obtient et renouvelle le certificat tout
seul : le nom doit pointer vers la machine, ports 80 et 443 ouverts. Les données (comptes et
attaques) sont dans le volume `api-data`, les certificats dans `caddy-data`.

| Réglage (`.env`) | Effet |
|------------------|-------|
| `SITE_ADDRESS` | Nom public du site ; `:80` pour du HTTP simple en développement. |
| `ALLOW_SIGNUP=false` | Ferme les inscriptions (les comptes existants restent). |
| `RETENTION_DAYS` | Durée de conservation des attaques, pour tous les comptes (30 jours). |

À savoir :

- **Pas d'e-mail** : ni vérification de l'adresse à l'inscription, ni récupération d'un mot de
  passe oublié. Le mot de passe se change depuis la page « Sondes », une fois connecté.
- **Les clés de sonde ne sont pas relisibles** : le serveur n'en garde qu'une empreinte. Une clé
  est affichée à sa création ; perdue, on en demande une nouvelle (l'ancienne cesse de marcher).
- **Limites** : chaque sonde peut envoyer 50 événements par seconde en continu (3000 d'un coup),
  au-delà le serveur répond 429 ; 10 tentatives de connexion d'affilée par adresse IP.
- **Pays des attaquants** (optionnel) : `./scripts/fetch-geoip.sh` télécharge la base gratuite
  DB-IP Country Lite dans le volume de l'API. Sans elle, tout fonctionne, sans drapeaux.

### Essayer sur son poste (Mac, PC)

```sh
cp .env.example .env
docker compose up -d --build
```

Ouvrir http://localhost:8080, créer un compte, copier la clé affichée, puis :

```sh
python3 scripts/simulate.py --key hw_... --loop     # faux événements au format Glutton
```

## La sonde (Raspberry Pi)

Prévu pour un Pi 3 ou plus récent avec un OS **64 bits**. Glutton ne fonctionne que sous Linux.

### 1. Déployer avec Ansible

Depuis une machine ARM64 de bureau (Mac Apple Silicon par exemple), avec Docker et Ansible :

```sh
cd ansible
cp inventory.example.ini inventory.ini     # adresse du Pi, honeywatch_url, sensor_key
ansible-playbook -i inventory.ini playbook.yml -K
```

`honeywatch_url` est l'adresse du serveur, `sensor_key` la clé copiée depuis la page « Sondes »
(la page affiche les deux lignes à coller). `-K` demande le mot de passe `sudo` du Pi
(Raspberry Pi OS ne permet plus `sudo` sans mot de passe par défaut).

Le playbook fait tout, et peut être relancé sans risque après chaque modification :

1. **Sur ta machine** : compile l'image Glutton et l'exporte dans `ansible/build/`. Le Pi est
   trop petit pour ça : Glutton dépend de Spicy, une chaîne de compilation C++ sans binaire
   ARM64, qui demande plusieurs Go de RAM et beaucoup de temps la première fois.
2. **Sur le Pi** : met le système à jour (et active les mises à jour de sécurité
   automatiques), restreint SSH aux clés, installe Docker si besoin, charge le module noyau
   `xt_TPROXY`, vérifie la clé auprès du serveur, copie la sonde dans `/opt/honey-watch`,
   écrit le `.env`, charge l'image, démarre et vérifie.

Ce qu'il règle tout seul :

| Réglage | Comment |
|---------|---------|
| Déplacement du vrai sshd | Tant que sshd occupe le 22, le honeypot ne voit aucune attaque SSH. `ansible_port` dans l'inventaire est le port où sshd doit **finir** (44224 dans l'exemple). Le playbook s'y connecte s'il y répond déjà, sinon passe par `ssh_initial_port` (22) et fait la bascule : arrêt du honeypot, sshd ouvert sur les deux ports, contrôle d'une connexion neuve sur le nouveau, puis fermeture de l'ancien. En cas d'échec il revient en arrière et garde le port par lequel il est connecté. |
| Interface réseau | Celle de la route par défaut (`glutton_interface=wlan0` pour forcer). |
| Clé de sonde | Demandée au serveur depuis le Pi avant de démarrer : une clé inconnue ou un serveur injoignable arrête le playbook avec la raison. Un `honeywatch_url` en `http://` est refusé (la clé voyagerait en clair), sauf `-e allow_insecure_server=true` pour un serveur de test. |
| Ports à ne pas capturer | Le vrai sshd, le mDNS (5353, sinon le nom `.local` du Pi cesse de répondre) et le DHCP (67, 68, du bruit du réseau local). |
| SSH par clé uniquement | Désactive les mots de passe et le login root, après avoir vérifié qu'une clé est installée. Il ouvre ensuite une connexion neuve par clé et vérifie qu'un mot de passe est refusé ; au moindre échec il annule le changement et s'arrête. |

Pour ne pas toucher à SSH ou aux paquets : `-e harden_ssh=false`, `-e system_upgrade=false`,
`-e allow_reboot=false` (sinon le Pi redémarre seul quand une mise à jour le demande).

Variables optionnelles, à mettre dans l'inventaire : `public_addresses` (ton IP publique,
retirée des données envoyées), `extra_ignore_ports`.
Pour recompiler Glutton après avoir changé sa version : `-e glutton_rebuild=true`.

Derrière un proxy d'entreprise qui inspecte le TLS (Zscaler…), la compilation échoue sur une
erreur de certificat : déposer le certificat racine du proxy, au format PEM, dans
`sensor/glutton/extra-ca/<nom>.crt`. Il n'est utilisé que pendant la compilation, jamais copié
dans l'image finale.

**Pi installé avec l'ancienne version** (API et dashboard sur le Pi) : relancer le playbook
suffit. Il retire les conteneurs `api` et `web` du Pi et ne garde que Glutton. Les attaques
déjà stockées sur le Pi restent dans son volume Docker `honey-watch_api-data` ; elles ne sont
pas importées sur le serveur.

### 2. Ou à la main

```sh
# sur la machine de bureau, dans sensor/
SENSOR_KEY=x HONEYWATCH_HOST=x docker compose build glutton
docker save honeywatch-glutton | ssh pi@raspberry docker load

# sur le Pi, dans une copie du dossier sensor/
sudo modprobe xt_TPROXY
cp .env.example .env     # HONEYWATCH_HOST, SENSOR_KEY, HOST_SSH_PORT, GLUTTON_INTERFACE
docker compose up -d --no-build
```

`HOST_SSH_PORT` doit être le port du **vrai** sshd du Pi : Glutton capture tous les autres,
une valeur fausse et l'accès SSH est perdu. Pour recevoir les attaques SSH, déplacer d'abord
sshd du 22 vers un autre port (ce que le playbook fait tout seul).

### 3. Exposer le Pi

Glutton ne traite que l'IPv4. Si ta box donne une adresse IPv6 publique au Pi, ses ports
réels (SSH) sont joignables en IPv6 selon le pare-feu de la box, et rien de ce trafic
n'apparaît dans le dashboard.

Derrière une box, rien n'arrive tant que les ports ne sont pas redirigés vers le Pi : mettre le
Pi en DMZ, ou rediriger les plages de ports voulues.

- **Seul le trafic Internet est remonté.** Glutton n'envoie pas au serveur les connexions venant
  d'adresses privées : un test depuis ton réseau local n'apparaîtra pas dans le dashboard
  (il reste visible dans `docker compose logs glutton`).
- **Le Pi devient une machine exposée sur ton réseau domestique.** Glutton n'exécute rien de ce
  qu'il reçoit, mais il tourne avec le réseau de l'hôte : l'isoler si possible (réseau invité,
  VLAN), et ne rien y laisser de précieux.
- **Si le serveur est injoignable**, les attaques reçues pendant ce temps ne sont pas remontées
  après coup (elles restent dans les journaux de Glutton sur le Pi).

## Le dashboard

- **Connexion** : le dashboard montre les attaques du compte connecté ; sans session, il
  renvoie à la page de connexion. « Sondes » (en haut à droite) mène aux clés et au compte.
- **La scène** : glisser pour tourner autour de l'île, molette pour zoomer, survol d'un
  zombie pour le détail de l'attaque. Les zombies sortent de la mer, remontent vers la
  maison, et le phare les foudroie à la clôture.
- **Rotation** (bouton en haut à droite, ou barre d'espace) arrête ou reprend la rotation
  automatique de la vue ; le choix est mémorisé par le navigateur.
- **Jour et nuit** suivent l'horloge et la date du visiteur (soleil calculé pour une latitude
  tempérée de l'hémisphère nord, sans demander sa position) : aube, plein jour, couchant, nuit
  étoilée sous la lune. `?hour=22.5` force une heure pour voir.
- **Période** (1 h, 24 h, 7 j, Tout) : s'applique aux compteurs, au bestiaire, au butin et au
  journal. Au-delà de 2 h, les chiffres viennent de compteurs horaires (la fenêtre commence à
  l'heure pile), ce qui garde le dashboard rapide avec des centaines de milliers d'attaques.
- **Journal** : les 100 dernières attaques de la période à l'ouverture ; faire défiler vers le bas
  charge les précédentes, jusqu'au début de la période.
- **`H`** masque les panneaux pour ne garder que l'île (ou `?clean` dans l'adresse).
- **`?demo`** dans l'adresse remplace les données par des attaques simulées, sans rien
  écrire et sans compte : pratique pour voir la scène vivre avant les premières vraies attaques.
  `?demo=1000` simule un assaut d'environ 1000 zombies simultanés (test de charge).
- La horde est dessinée en une douzaine d'appels quel que soit son nombre (un par type de
  zombie, poses envoyées au GPU dans une texture), avec un modèle allégé pour les plus
  lointains : jusqu'à 1100 zombies à l'écran.
- Il faut un navigateur avec WebGL 2 (tous les navigateurs récents).

| Zombie | Attaque | Signe distinctif |
|--------|---------|------------------|
| Rôdeur | brute-force SSH | le zombie de base, bras tendus |
| Infiltré | shell obtenu : commandes tapées, fichiers déposés | capuche sombre, un couteau à la main |
| Noyé | brute-force Telnet | marin gonflé, marinière, algues |
| Porteur | brute-force FTP | courbé sous une caisse |
| Rampant | chasse aux secrets (`.env`, `.git`, backups) | se traîne à plat ventre, mains en sang |
| Fouineur | scan WordPress, phpMyAdmin, pages d'admin | petit, rapide, un sac sur l'épaule |
| Enragé | exploit (RCE, traversal, log4shell, shellcode SMB) | couvert de sang, bras tendus, il court |
| Traînard | scan HTTP générique | un bras en moins, une jambe raide |
| Colosse | bases de données (MySQL, Redis, MongoDB, MSSQL…) | énorme, torse nu, lent |
| Guetteur | bureau à distance (RDP, VNC…) | grand, décharné, en noir, un seul œil |
| Mécano | objets connectés, caméras, VoIP, protocoles industriels | combinaison orange et casque de chantier |
| Éclaireur | sondage de ports, protocole non reconnu | sec, casquette rouge, il court |

Le panneau du bas liste les protocoles et ports les plus visés : c'est là qu'on repère ce qui
mériterait son propre zombie ou un traitement à part.

## Ajouter du spécifique

| Besoin | Où |
|--------|----|
| Ranger un protocole dans un type de zombie | `classify()` et les ensembles `_DB`, `_REMOTE`, `_IOT` dans `api/app.py` |
| Extraire plus de détails d'un protocole Glutton | `convert()` dans `api/glutton.py` (champs décrits dans `docs/protocols/` de Glutton) |
| Nouveau zombie | `CATEGORIES` dans `web/static/app.js`, modèle 3D dans `web/static/models.js` (`KINDS` : variantes d'un même corps) |
| Changer le décor | `web/static/world.js` : relief (`terrain()`), maison, phare, ponton, océan, ciel |
| Brancher un autre honeypot | lui faire poster sur `POST /api/ingest` (format ci-dessous) |

Format natif de `POST /api/ingest` (`Authorization: Bearer <clé de sonde>`, 500 événements au
plus par requête) :

```json
{"events": [{"ts": 1794600000, "service": "ssh", "kind": "ssh.login",
             "src_ip": "203.0.113.7", "src_port": 51234, "dst_port": 22,
             "username": "root", "password": "123456", "data": {"client": "SSH-2.0-Go"}}]}
```

## Données

Tout est sur le serveur, dans la base SQLite du volume `api-data` : tables `users`, `sensors`,
`events` (chaque ligne porte son compte ; rétention : `RETENTION_DAYS`) et `tally` (compteurs
horaires). Supprimer un compte depuis la page « Sondes » efface ses sondes et ses attaques.
Sur le Pi, Glutton garde ses propres fichiers (charges utiles, échantillons) dans le volume
`glutton-var`, plafonné à 1 Go par sa configuration.

```sh
docker compose exec api python -c "
import sqlite3; db = sqlite3.connect('/data/honeywatch.db')
for row in db.execute('select email, (select count(*) from events where user_id = users.id) from users'): print(row)"
```

API en lecture, avec la session du navigateur : `GET /api/events?limit=&hours=&category=&src_ip=&before_id=`,
`GET /api/stats?hours=24`, `GET /api/stream` (SSE).
