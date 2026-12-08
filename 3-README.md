# File Hosting runtime

Backend for the File Hosting web app (https://filehosting.web.app).
Verifies Firebase ID tokens, stores one folder per user, runs Python/Node projects
as subprocesses and streams their terminal output.

Endpoints: /health, /api/projects (GET/POST), /api/projects/:name/(install|run|stop|logs),
/api/stop-all. Free limits: 2 MB per file, 3 running projects per user.
