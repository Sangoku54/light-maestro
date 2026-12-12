# Runbook — Release Windows + auto-update LWS

**Dernière release : 1.0.48 (2026-12-12, version écrasée avec le fix audio ShowManager).** Ce document encode les pièges
rencontrés sur les releases. À relire AVANT chaque build de release.

---

## 0 bis. Les DEUX commandes de release (ne rien faire à la main)

```powershell
npm run check           # porte : tsc (3x) + vitest
npm run dist            # build NSIS + portable + blockmap
npm run publish:github  # release GitHub (tag + latest.yml + setup + blockmap + portable)
npm run verify:release  # verifie les DEUX canaux depuis l'internet (exit 1 si casse)
```

- `publish:github` lit le token dans le Credential Manager (`git credential
  fill`) : **aucun secret dans le depot**. Il resout le nom reel du depot,
  cree le tag, cree la release et televerse les assets, puis verifie.
- `verify:release` compare les octets **servis** au binaire local (sha512 +
  taille) : c'est le contrôle qui manquait en 1.0.45 (le build était parfait,
  le canal principal était en 404, et personne ne l'a vu avant que
  l'utilisateur ne le signale sur son PC).

**Ordre impératif :** `check` → `dist` → `publish:github` → (upload LWS par
l'utilisateur) → `verify:release` → 0 échec.

**Validation terrain (20/11/2026, release 1.0.46) :** la chaîne complète a été
validée **de bout en bout sur matériel réel** pour la première fois — MAJ
automatique 1.0.44 → 1.0.46 proposée et installée sur le PC live, remote
fonctionnelle sur tablette. Les tests automatisés ne disent pas si le
téléchargement de ~99 Mo et le remplacement de l'exe fonctionnent : seul un
test manuel sur le poste de l'utilisateur le prouve.

**Release 1.0.47 (20/11/2026) :** `verify:release` → **0 échec** (21
contrôles : 8 GitHub + 7 LWS + 6 site). Voir § 0 ter pour le piège rencontré
sur cet upload.

---

## 0. Ne jamais donner d'instructions d'upload "au large"

**Piège rencontré (1.0.45) :** j'ai dit "copie tout le dossier `site/`" alors
que seuls 2 fichiers avaient changé depuis le dernier upload. L'utilisateur a
uploadé ~10 Mo et des dizaines de fichiers pour rien.

**Règle :** avant de lister quoi uploader, **mesurer** :

```powershell
git diff --stat <commit-du-dernier-upload> HEAD -- site/
```

Le résultat EST la liste d'upload. Ne jamais élargir à la main.

De même pour `release/` : lister **exactement** les fichiers dont le nom ou le
contenu a changé, et dire explicitement lesquels **supprimer** sur le serveur.

### 0 ter. Piège (1.0.47) : upload « à moitié » — le site est à jour, `/download/` non

Sur la 1.0.47, l'utilisateur a uploadé les 2 pages du site **et oublié les
4 fichiers de `/download/`**. Résultat mesuré :

- `telecharger.html` en ligne annonçait bien v1.0.47 (SHA256 conformes) ;
- `/download/latest.yml` servait **encore** la 1.0.46 (`Last-Modified` de
  l'upload précédent) ;
- les 3 binaires 1.0.47 en **404**.

Ce n'était **ni** un cache **ni** un mauvais dossier : les sondes sur
`/download/`, `/downloads/`, `/dl/`, `/win/`, `/download/Win/`, `/fichiers/`,
`/releases/`, la racine du site, un sous-dossier `1.0.47/`, un `/setup/` et
3 variantes de casse de nom ont toutes répondu 404 → les fichiers n'étaient
nulle part.

**Règle :** un upload est « fait » quand **les 6 fichiers** sont posés
(4 dans `/download/` + 2 pages à la racine). Ne pas se fier à « c'est fait » :
relancer `npm run verify:release` et exiger **0 échec**. Le contrôle est
fiable parce qu'il compare les **octets servis** (taille + sha512) aux
binaires **locaux** : un `latest.yml` périmé qui reste en place est détecté
immédiatement (taille et sha512 divergents).

Symptôme caractéristique : le site annonce la bonne version, mais
`latest.yml` pointe encore sur l'ancienne → « la page est à jour, la MAJ
n'est pas proposée ».

---

## 0 quater. Écrasement d'une version déjà publiée (même numéro) — 1.0.48 (12/12/2026)

Re-publier la même version avec un nouveau binaire (fix) :
- GitHub : `publish:github -- <version> --tag <commit> --replace` (tag forcée +
  remplacement des assets, `latest.yml` en dernier). Vérifié : 0 échec.
- LWS : mêmes noms de fichiers → écrasement direct des 6 fichiers. **`latest.yml`
  est le maillon qui échoue en silence** : un upload qui l'oublie laisse le
  manifeste de l'ancienne version → l'auto-update reste bloqué sur l'ancienne.
- **Piège rencontre (12/12)** : `release/` est régénéré EN PLACE par `npm run
  dist`. Un upload du dossier fait AVANT le dernier `dist` contient les
  binaires de l'ancienne build (tailles presque identiques, 395 o d'écart sur
  le setup — `verify:release` le détecte par taille + sha512). Toujours uploader
  APRÈS le `dist` final et comparer la taille exacte dans le panneau.
- **Conséquence durable : une app déjà installée EN 1.0.48 ne se mettra JAMAIS
  à jour vers le 1.0.48 réécrasé** (même numéro → electron-updater « à jour »)
  → re-téléchargement manuel du setup. Les versions strictement inférieures
  (1.0.47) se mettront à jour normalement vers le 1.0.48 réécrasé.
- Les 3 exes 1.0.47 orphelins de `/download/` peuvent être supprimés (le
  manifeste ne les référence plus).

---

## 1. Configuration auto-update (package.json → `build`)

### Provider generic en PREMIER

```jsonc
"publish": [
  { "provider": "generic", "url": "https://light-maestro.com/download/", "channel": "latest" },
  { "provider": "github", "releaseType": "release" }
]
```

**Pourquoi l'ordre est critique :** `getAppUpdatePublishConfiguration()`
(app-builder-lib) prend `publishConfigs[0]` pour écrire
`release/win-unpacked/resources/app-update.yml`. Si `github` est en 1ᵉʳ,
l'exe embarqué pointe sur GitHub → l'app ne cherche **jamais** les MAJ sur LWS.

Conséquence : avec 2 providers, electron-builder écrit aussi
`release/<provider>/latest.yml` pour le 2ᵉ provider. **Seul le `latest.yml` à
la racine correspond au 1ᵉʳ provider (= generic = LWS).**

### Noms d'artefacts SANS espaces

```jsonc
"nsis":     { "artifactName": "Light-Maestro-Setup-${version}.${ext}" },
"portable": { "artifactName": "Light-Maestro-${version}.${ext}" }
```

**Pourquoi :** `computeSafeArtifactNameIfNeeded()` remplace les espaces par des
tirets pour GitHub. `latest.yml` se met alors à référencer un nom de fichier
qui **n'existe pas sur le disque** → l'auto-update télécharge en 404.

Avec des noms sans espaces, `safeArtifactName` = nom réel → `latest.yml`
référence toujours le fichier réellement produit.

---

## 1 bis. Auto-update : le canal d'une version DÉJÀ INSTALLÉE est figé dans son binaire

**Piège majeur (1.0.45) :** l'utilisateur était en **1.0.44** et l'app ne lui a
proposé aucune mise à jour. Diagnostic :

1. `app-update.yml` est écrit **au moment du build** dans l'exe. La 1.0.44 a
   été compilée quand `build.publish` ne contenait **que** `github` → son canal
   est GitHub, **pour toujours**. Elle ne regardera jamais LWS.
2. Or aucune **release** GitHub `v1.0.45` n'existait (seulement `v1.0.43` et
   `v1.0.44`) : l'updater lit `/releases/latest` → `v1.0.44` → « à jour ».
3. Et LWS était **vide** : `/download/latest.yml` et `/download/*.exe` en 404
   (les boutons de téléchargement du site étaient donc cassés aussi).

### Règles

- **Chaque release doit être publiée sur GitHub ET déposée sur LWS.**
  - GitHub = le canal que connaissent les versions déjà installées (1.0.43,
    1.0.44) et le repli automatique des versions ≥ 1.0.46.
  - LWS = le canal principal des versions ≥ 1.0.45 (provider `generic`).
- Le repli GitHub automatique est dans `electron/main.ts`
  (`fallbackToGithubFeed`) : si le canal principal échoue (404 / LWS down /
  manifest absent), l'app bascule sur la release GitHub **sans attendre**.
- La release GitHub doit contenir **exactement** :
  `latest.yml` (celui de la RACINE de `release/`), `Light-Maestro-Setup-<v>.exe`,
  `Light-Maestro-Setup-<v>.exe.blockmap`, `Light-Maestro-<v>.exe` (portable).
  Le `latest.yml` doit pointer vers le setup (`path:` / `files[].url`).

### Piège : le dépôt a été RENOMMÉ (`light-maestro` → `1.0.45`)

- L'ancien nom **redirige** (téléchargements, atom feed, API GET) → les
  anciennes versions installées continuent de fonctionner.
- Mais **écrire** via l'API sur l'ancien nom échoue : le POST reçoit un **301**
  et **PowerShell 5.1 transforme le POST en GET** → il renvoie l'objet *dépôt*
  au lieu de créer la release (échec SILENCIEUX : `tag_name` vide).
  → Toujours résoudre `full_name` (`GET /repos/Sangoku54/light-maestro` →
  `full_name`) et écrire dessus.
- Et l'URL doit contenir `/releases` : un POST sur `/repos/<owner>/<repo>`
  ne crée rien.

### Piège majeur : le NOM DU DOSSIER serveur est figé dans le binaire

`app-update.yml` embarqué contient `url: https://light-maestro.com/download/`
et les pages du site pointent vers `./download/…`. Donc **le dossier serveur
doit s'appeler exactement `download`** (singulier), à la racine du site.

Historique du piège (1.0.46) : l'ancienne config publishait vers
`https://releases.lightmaestro.app/win` (section `build.win` de l'ancien
`package.json`) → d'où le dossier **`Win`** sur le serveur. L'URL a ensuite
été changée en `/download/`, mais **le dossier sur le serveur n'a pas été
renommé** : les fichiers ont atterri dans `/downloads/` (le dossier du panel
LWS) → 404 sur `/download/latest.yml` → auto-update muette et boutons du
site cassés, alors que « l'upload était fait ».

Constatée sur le serveur (release 1.0.46) :

| URL | Contenu |
|---|---|
| `/download/latest.yml` | 404 ← **le code attend ici** |
| `/downloads/latest.yml` | v1.0.46 + setup + blockmap + portable (les bons fichiers) |
| `/win/latest.yml` | v1.0.45 **périmé** (size 98 961 500 ≠ 98 962 029 du build final), setup 404 |

### Règle

- **Renommer le dossier sur le serveur**, ne jamais changer l'URL dans le code :
  l'URL est figée dans les binaires **déjà installés** (1.0.45, 1.0.46) et
  dans les pages du site. Changer le code exigerait un rebuild **ET**
  laisserait les versions installées sur `/download/` → plus aucune MAJ.
- Nettoyer les dossiers obsolètes (`/win/`) : un `latest.yml` périmé qui
  pointe vers un binaire absent fait échouer le téléchargement en silence.
- `npm run verify:release` **sonde automatiquement** les emplacements
  courants quand `/download/latest.yml` est en 404 et affiche où sont
  vraiment les fichiers. Ne pas s'arrêter au « HTTP 404 ».

### Piège : `target_commitish` invalide

Un SHA court (`161f527`) est refusé par GitHub (422 `invalid`). Si le tag
existe déjà (poussé sur `origin`), **ne pas envoyer** `target_commitish`.

### Pièges du script `npm run publish:github` (rencontrés en 1.0.46)

Ces deux bugs ont fait échouer le script **avant toute écriture** (donc sans
état partiel) — ils sont corrigés, mais ils rappellent deux règles :

- **Portée des variables** : une fonction de module ne voit pas une `const`
  déclarée dans une closure. `TOKEN` doit être un `let` **au niveau module**,
  sinon `api()` / `uploadAsset()` lèvent `ReferenceError: TOKEN is not defined`
  au premier appel.
- **Signature du helper `git()`** : il attend **un tableau**
  (`git(['tag', '--list', TAG])`), pas des arguments séparés
  (`git('tag', '--list', TAG)` → `TypeError: The "args" argument must be of
  type object`).
- Toujours passer par `node --check scripts/publish-github-release.cjs`
  avant de lancer la publication.

### Vérifier ce que voit vraiment l'app installée

```powershell
# 1. le dernier tag publie (ce que lit electron-updater)
Invoke-RestMethod "https://api.github.com/repos/Sangoku54/light-maestro/releases/latest" -Headers @{ 'User-Agent'='x' } | Select-Object tag_name
# 2. le manifest telecharge par l'app, via l'ancien nom (redirection)
Invoke-WebRequest "https://github.com/Sangoku54/light-maestro/releases/download/v1.0.45/latest.yml" -UseBasicParsing | Select-Object StatusCode
# 3. le binaire telechargeable (taille == latest.yml `size:`)
Invoke-WebRequest "https://github.com/Sangoku54/light-maestro/releases/download/v1.0.45/Light-Maestro-Setup-1.0.45.exe" -Method Head -UseBasicParsing | Select-Object Headers
```

---

Ne pas livrer un build sans ces 3 vérifications.

### a) `app-update.yml` embarqué pointe sur LWS

```powershell
Get-Content "release\win-unpacked\resources\app-update.yml"
```
→ attendu : `provider: generic` + `url: https://light-maestro.com/download/`

### b) `latest.yml` référence un fichier qui EXISTE

```powershell
node -e "const y=require('js-yaml'),f=require('fs');const i=y.load(f.readFileSync('release/latest.yml','utf8'));const b='https://light-maestro.com/download/';console.log('url:',new URL(i.files[0].url,b).href);console.log('setup existe:',f.existsSync('release/'+i.files[0].url));console.log('blockmap existe:',f.existsSync('release/'+i.files[0].url+'.blockmap'))"
```
→ attendu : les 2 `existe: true`, et l'URL qui correspond au nom sur disque.

### c) Pas de sous-dossier provider parasite

```powershell
Get-ChildItem "release" -Recurse -Filter "*.yml" | Select-Object FullName
```
→ si `release/generic/` ou `release/github/` apparaît, c'est que l'ordre des
providers a changé → `latest.yml` à la racine n'est plus le bon.

---

## 3. Placeholders interdits

**Piège (1.0.45) :** `https://ton-domaine.lws.to/download/` est resté dans
`package.json` pendant 2 builds. L'app aurait cherché les MAJ sur un domaine
inexistant → erreur 404 silencieuse.

Avant chaque build :

```powershell
Select-String -Path package.json,electron\**\*.ts,release\win-unpacked\resources\app-update.yml -Pattern "ton-domaine|example\.com|PLACEHOLDER"
```

Le domaine réel est **https://light-maestro.com/** (le site vitrine et l'API
license utilisent déjà ce domaine).

---

## 4. Cohérence site ↔ release

Le site (`site/telecharger*.html`) doit pointer sur les **mêmes noms de
fichiers** que ceux produits par le build, et afficher le **SHA256 réel** :

```powershell
(Get-FileHash "release\Light-Maestro-Setup-1.0.45.exe" -Algorithm SHA256).Hash
```

Les noms sont construits en JS : `FILE_PORTABLE` / `FILE_SETUP` dans
`site/telecharger.html` et `site/telecharger-en.html`.

---

## 5. Inverser les tooltips i18n = se tromper

**Piège (1.0.45) :** j'ai changé `mountGroundTipText` de « vers le haut » vers
« vers le bas » sur la foi d'une note antérieure, sans vérifier le moteur.
Faux : `clampTiltZone()` impose `ground → élévation [0°, +90°]`, donc une
fixture au sol ne descend **jamais** sous l'horizon → le faisceau part vers le
haut. Le texte d'origine était correct, ma correction l'avait cassé.

**Règle :** tout changement de texte décrivant un comportement doit être
validé contre le **code du moteur**, pas contre une note ou un souvenir.
Chercher la fonction qui implémente le comportement, et lire ses tests.

---

## 6. Checklist finale

- [ ] `npm run check` → tsc (3×) + vitest verts
- [ ] `npm run dist` → NSIS + portable + blockmap
- [ ] Vérif 2a (app-update.yml = generic/LWS)
- [ ] Vérif 2b (latest.yml → fichier + blockmap existants)
- [ ] Vérif 2c (pas de sous-dossier provider)
- [ ] Vérif 3 (zéro placeholder)
- [ ] `npm run publish:github` → release + tag + 4 assets, vérification incluse
- [ ] **Upload LWS** (`/download/`) mesuré via `git diff --stat` → sans quoi le canal principal est en 404 et les boutons du site sont cassés
- [ ] `npm run verify:release` → **0 échec** sur les deux canaux + les boutons du site
- [ ] `git diff --stat <dernier-upload> HEAD -- site/` → liste d'upload exacte
- [ ] SHA256 du site = SHA256 réel du fichier
- [ ] Lister les fichiers à **supprimer** sur le serveur (obsolètes)
- [ ] Commit + push

## 7. Tests visuels à faire par l'utilisateur (je ne peux pas lancer Electron)

- [ ] Shift+clic dans la liste Fixtures → multi-sélection (ne remplace pas)
- [ ] Preset « High 4m » → hauteur 4 m (pas 5)
- [ ] Badge de groupe sur les tracks EFX / CLR / STR / DIM (timeline)
- [ ] Cible manuelle (Target) : la fixture ne dérive plus après le clic
