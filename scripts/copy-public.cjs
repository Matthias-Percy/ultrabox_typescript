const fs = require("node:fs");
fs.mkdirSync("public", { recursive: true });
fs.cpSync("website", "public", { recursive: true, force: true });
