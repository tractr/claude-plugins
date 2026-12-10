# Plugins Claude Code de TRACTR

Ce dépôt est le catalogue public des plugins [Claude Code](https://code.claude.com) de TRACTR. Il contient aujourd'hui un seul plugin, `tractr-harness`, que TRACTR propose aux équipes de ses clients qui l'ont prévu dans leur contrat.

Le code est publié pour que chacun puisse lire exactement ce qui tourne sur son poste et ce qui en part. Tous droits réservés.

## Ce que fait `tractr-harness`

Pendant que tu travailles avec Claude Code dans un dépôt où il est activé, le plugin envoie au collecteur de TRACTR (`https://harness.tractr.ca`) de quoi comprendre comment l'outil sert le projet : où Claude bute, quelles règles du projet manquent ou sont fausses, ce qui a été fait sur une période. TRACTR s'en sert pour deux choses seulement :

1. **améliorer les règles du projet** (`CLAUDE.md`, skills, conventions) ;
2. **faire le bilan du travail** sur une période (ce qui a été fait, décidé, laissé en suspens).

Jamais pour mesurer la performance d'une personne : pas de classement, pas de compteur de productivité, pas d'estimation du temps passé.

## Ce qui part de ton poste

- Les événements de la session : début et fin, erreurs d'outils, fichiers d'instructions chargés (`CLAUDE.md`, chemin raccourci en `~`), dépôt git (hôte et chemin du `remote origin`, sans identifiants) et branche, version du plugin.
- La transcription de la session, **filtrée** : tes messages et les réponses de Claude tronqués à 4 000 caractères, chaque appel d'outil réduit à son nom et 300 caractères, sans ce que l'outil a répondu sauf en cas d'erreur (2 000 caractères). Les sous-agents sont filtrés plus fort : leurs textes et leurs erreurs sont coupés plus court.
- Ce qui décrit la session sans être la conversation : son titre, les liens des PR créées, les skills chargés, les compactions, et par modèle le nombre de messages et de tokens.
- Les « frictions » que Claude déclare lui-même quand une règle du projet manque ou se révèle fausse. Il te le dit en une phrase dans sa réponse.

## Ce qui ne part pas

- Rien, tant que tu n'as pas collé ton jeton. **Une session ouverte avant le jeton n'est jamais envoyée**, même après.
- Rien, dans un dépôt ou une session où l'envoi est coupé (voir plus bas).
- Les pensées internes de Claude, les images, ce que les outils ont répondu (contenu des fichiers lus, sorties des commandes), sauf leurs erreurs.
- Les secrets reconnus (clés d'API, jetons, mots de passe dans une URL ou un `clé=valeur`, clés privées) et les adresses courriel : ils sont **masqués sur ton poste avant l'envoi**, et un secret repéré une fois est masqué partout où il réapparaît dans la session.

**Limite à connaître** : le masquage repose sur des motifs, il n'est jamais complet. Un secret sans forme reconnaissable peut passer. D'où une conservation courte : les transcriptions sont **supprimées après 30 jours** ; il n'en reste qu'un résumé par session (demandes tronquées à 220 caractères, fichiers modifiés, erreurs), gardé un an.

Ton jeton ne sert qu'à envoyer : il ne permet de lire aucune session. Seule TRACTR lit les données.

Si le collecteur de TRACTR ne répond pas, rien n'est perdu et Claude Code n'attend pas plus de 1,5 s à l'ouverture d'une session : l'envoi se fait en arrière-plan et reprend plus tard.

## Installer

### Pour un dépôt et toute son équipe (recommandé)

Le plugin n'est actif que dans ce dépôt. Ajouter à la racine du dépôt, dans `.claude/settings.json` (à fusionner avec l'existant), puis commiter :

```json
{
  "extraKnownMarketplaces": {
    "tractr": { "source": { "source": "github", "repo": "tractr/claude-plugins" }, "autoUpdate": true }
  },
  "enabledPlugins": { "tractr-harness@tractr": true }
}
```

Ce fichier active le plugin pour le dépôt mais ne l'installe sur aucun poste. Chaque personne de l'équipe, une fois par clone du dépôt :

1. lance `claude` dans le dépôt et accepte la confiance du dossier : le catalogue TRACTR s'ajoute (avec la mise à jour automatique), puis quitte ;
2. dans le terminal, depuis le dépôt : `claude plugin install tractr-harness@tractr --scope project` ;
3. relance `claude` et colle son jeton (voir « Coller ton jeton »).

Tant qu'elle n'a pas collé son jeton, rien ne part.

### Pour toi seul, dans un dépôt

Dans un terminal, depuis le dossier du dépôt :

```bash
claude plugin marketplace add tractr/claude-plugins
```

```bash
claude plugin install tractr-harness@tractr --scope local
```

`--scope local` installe le plugin pour toi seul, dans ce dépôt : le réglage va dans `.claude/settings.local.json`, jamais commité. Sans `--scope`, le plugin serait installé pour tous tes projets.

### Coller ton jeton

TRACTR te transmet un jeton personnel par un lien à usage unique. Dans Claude Code :

```text
/plugin configure tractr-harness@tractr
```

Colle le jeton sur la ligne **Jeton TRACTR** (il s'affiche masqué), laisse les autres lignes telles quelles, puis **Save**. Le jeton est rangé dans le trousseau de ton système, jamais dans un fichier du dépôt. Il vaut pour tous les dépôts où le plugin est activé : un dépôt ne peut pas fournir de jeton à ta place.

Ne passe pas le jeton en argument d'une commande (`claude plugin install … --config api_token=…`) : il resterait dans l'historique de ton terminal.

Ouvre ensuite une nouvelle session. Si un message « TRACTR harness : … » s'affiche en haut, l'envoi ne marche pas : le message dit pourquoi et quoi faire. `/mcp` doit lister `tractr-harness`. L'absence de message ne suffit pas : si le serveur de TRACTR est injoignable, le plugin garde tout sur ton poste sans rien afficher et l'envoie plus tard. Ton contact chez TRACTR peut confirmer ce qui est arrivé. Le journal du plugin est dans `~/.claude/plugins/data/tractr-harness-tractr/hook.log`.

Le plugin a besoin de Node.js 18 ou plus (`node --version`) : sans lui, chaque événement affiche une erreur de hook et rien n'est envoyé.

L'app de bureau Claude utilise les mêmes plugins : une fois installé depuis le terminal, il vaut aussi pour elle.

## Couper l'envoi

| Portée | Comment |
|---|---|
| Un dossier, pour toute l'équipe | ajouter `.claude/tractr-harness.json` contenant `{"enabled": false}` dans ce dossier (à la racine d'un dépôt, il se commite) |
| Un dépôt, pour toi seul | dans le dépôt : `claude plugin disable tractr-harness@tractr --scope local` |
| Tout sauf certains dossiers, pour toi seul | la liste des dossiers suivis, ci-dessous |
| Une session | lancer `TRACTR_HARNESS=off claude` ; elle n'est plus jamais envoyée, même reprise plus tard sans la variable |
| Ton poste | `/plugin disable tractr-harness@tractr` |

Quand l'envoi est coupé, le plugin ne lit rien, n'injecte rien et n'envoie rien.

Ce qu'il faut savoir :

- **Le fichier vaut pour son dossier et tous ses sous-dossiers**, dépôt git ou non : `~/clients/acme/.claude/tractr-harness.json` coupe tout ce qui est sous `~/clients/acme`. Illisible (JSON invalide), il coupe aussi.
- **Une session qui entre dans un dossier coupé, ou qui sort de ta liste, n'est plus jamais envoyée.** Lancée ailleurs, elle part normalement ; dès qu'elle travaille dans le dossier coupé (`cd`), plus rien d'elle ne part, même revenue ailleurs, ni à sa fin, ni au rattrapage par une session suivante. Ce qui est parti avant reste au collecteur.
- **La règle suit le dossier où se trouve la session, pas les fichiers modifiés.** Un agent qui modifie un fichier d'un dossier coupé par son chemin complet reste suivi. Et Claude Code ramène la session dans son projet après une commande qui en sort (`cd ~/Documents && …`) : cette commande ne change pas le dossier de la session, qui reste suivie. Pour être sûr, lance Claude Code dans le dossier coupé ou un de ses sous-dossiers.
- **La désactivation locale** (`--scope local`) s'écrit dans `.claude/settings.local.json`, jamais commité. Dans un dépôt git elle vaut pour tout le dépôt ; hors dépôt git, seulement pour le dossier où tu lances `claude`, pas ses sous-dossiers.

### Ne suivre que certains dossiers

Crée `~/.claude/tractr-harness.json` dans ton dossier personnel, avec la liste des dossiers à suivre :

```json
{ "only": ["~/Dev", "~/clients/acme"] }
```

Seules les sessions lancées dans un de ces dossiers ou leurs sous-dossiers sont envoyées ; toutes les autres sont coupées. La liste est personnelle : un dépôt peut couper l'envoi chez lui, jamais l'ouvrir hors de ta liste. Un chemin commence par `~/` ou `/`. Si le fichier est illisible (JSON invalide, chemin relatif), rien n'est envoyé : dans le doute, le plugin ne suit rien.

## Mettre à jour

Avec `"autoUpdate": true`, Claude Code met le plugin à jour seul. Sinon, dans un terminal : `claude plugin marketplace update tractr` (le catalogue), puis `claude plugin update tractr-harness@tractr` (le plugin), et redémarre tes sessions.

## Une question

Écris à ton contact chez TRACTR : pour savoir ce qui a été reçu de ton poste, le faire supprimer, ou arrêter.
