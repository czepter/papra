---
'@papra/app': minor
---

MCP clients can now download the original file of a document: the new `create_document_download_url` tool returns a short-lived signed URL that serves the file with a `GET` request and can be used several times until it expires.
