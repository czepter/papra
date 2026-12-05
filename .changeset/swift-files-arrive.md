---
'@papra/app': minor
---

MCP clients can now upload PDFs and other files directly instead of base64 encoding them: the new `create_document_upload_url` tool returns a short-lived, single-use signed URL that accepts the file as the body of a `PUT` request.
