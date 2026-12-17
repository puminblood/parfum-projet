# Parfum — carnet de projets

Application locale de suivi des projets d’évaluation en parfumerie. Les données restent sur l’ordinateur et l’application ne se connecte pas aux logiciels de l’entreprise.

## Démarrage sous Windows

1. Décompressez le dossier `parfum-projets` dans un emplacement où vous avez les droits d’écriture, par exemple Documents.
2. Double-cliquez sur **Lancer Parfum.exe**.
3. Au premier démarrage, une connexion Internet est nécessaire pour récupérer Node.js et les dépendances de l’application. Node.js est vérifié avec l’empreinte publiée par son site officiel.
4. Votre navigateur s’ouvre dès que l’application est prête. Aucun terminal n’est affiché.

Pour fermer l’application et sa base locale proprement, double-cliquez sur **Fermer Parfum.exe**. Les données sont conservées dans `%LOCALAPPDATA%\ParfumProjets`, même si vous déplacez ou remplacez le dossier de l’application.

## Démarrage sous macOS

Les scripts macOS sont dans `macos/`. Décompressez le projet dans un dossier où votre compte peut écrire, ouvrez Terminal dans ce dossier, puis accordez le droit d’exécution une seule fois :

```sh
chmod +x "macos/Lancer Parfum.command" "macos/Fermer Parfum.command"
```

Double-cliquez ensuite sur **Lancer Parfum.command** pour démarrer l’application ou la rouvrir dans le navigateur. Au premier lancement, le script télécharge Node.js v26.13.1 depuis nodejs.org, vérifie sa somme SHA-256 officielle, puis installe les dépendances verrouillées. Une connexion Internet est nécessaire pendant cette préparation. Le dossier du projet doit rester accessible en écriture pour `node_modules`.

Pour arrêter le serveur et fermer proprement la base locale, double-cliquez sur **Fermer Parfum.command**. Les données et le runtime Node.js restent dans `~/Library/Application Support/ParfumProjets`; les journaux sont dans son sous-dossier `logs`.

Ces scripts ne constituent pas encore une application `.app` signée et notarisée. macOS peut afficher un avertissement pour des fichiers non signés; ne contournez cet avertissement que si vous avez obtenu le paquet depuis une source de confiance. La compatibilité doit encore être validée sur un Mac Apple Silicon et un Mac Intel avant distribution.

## Fonctionnalités

- Vue d’ensemble avec calendrier hebdomadaire navigable et projets triés par échéance.
- Liste des projets avec recherche et filtres par statut et décision.
- Fiche détaillée, notes personnelles, références, RMC et suivi de l’étape courante.
- Équipe répartie entre commercial, assistant commercial et parfumeurs.
- Références et intervenants réutilisables entre les projets.
- Données locales dans une base SQLite chiffrée, chaque ligne disposant d’un identifiant unique.

## Stockage

- Windows : `%LOCALAPPDATA%\ParfumProjets`
- macOS : `~/Library/Application Support/ParfumProjets`
- Base chiffrée : sous-dossier `data/parfum.sqlite` de l’emplacement ci-dessus.
- Journaux : sous-dossier `logs` de l’emplacement ci-dessus.

## Données et sécurité locale

- Les projets, notes et références sont stockés dans une base SQLite chiffrée locale. Le code de l’application ne les envoie à aucun service distant.
- Le premier démarrage télécharge Node.js depuis `nodejs.org` et installe les dépendances verrouillées dans `package-lock.json` depuis npm. Cette étape nécessite Internet, mais ne transmet pas les données de l’application.
- Au premier lancement, créez un mot de passe d’au moins 12 caractères. Il sert à chiffrer et déverrouiller la base avec ChaCha20-Poly1305. Le mot de passe n’est pas enregistré. En cas d’oubli, la base ne peut pas être récupérée ; conservez-le dans un endroit sûr.
- La base, ses journaux temporaires et fichiers temporaires SQLite sont chiffrés. Une fois les dépendances installées, le fonctionnement de l’application ne nécessite pas Internet.
- L’API n’écoute que sur `127.0.0.1`. Elle vérifie l’hôte et l’origine ; les routes de données exigent une session créée après saisie du mot de passe. Le cookie de session est inaccessible au JavaScript de la page. Ces contrôles réduisent les accès déclenchés depuis un autre site, sans protéger contre un programme déjà exécuté sous le même compte utilisateur.
- Activez aussi BitLocker sous Windows ou FileVault sous macOS pour protéger les autres fichiers de l’ordinateur et renforcer la protection en cas de perte ou de vol.
- Les exécutables distribués ne sont pas signés par un certificat éditeur. Vérifiez leur provenance avant de les lancer.

Le lanceur est une petite application Windows native. Il n’utilise ni PowerShell ni VBScript pour démarrer l’application. Il démarre le serveur Node.js sans fenêtre de terminal et le navigateur affiche l’interface. Ce paquet n’est pas signé avec un certificat éditeur ; Windows peut donc afficher un avertissement de réputation lors du premier lancement.

## Dépannage

Si le démarrage échoue, vérifiez la connexion Internet au premier lancement et consultez `installation.log` ou `server.log` dans le dossier `logs` indiqué ci-dessus. Ne restaurez pas un fichier que Microsoft Defender a supprimé et ne créez pas d’exclusion antivirus sans vérification du fichier concerné.
