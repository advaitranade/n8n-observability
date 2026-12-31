# certs

Only for `docker-compose.external.yml` with an n8n whose HTTPS certificate is signed by your company's own CA.
Put the CA certificate here (PEM), for example `company-ca.pem`, and set in `.env`:

```
NODE_EXTRA_CA_CERTS=/certs/company-ca.pem
```

The folder is mounted read-only into the sidecar at `/certs`. `*.pem` files are git-ignored. n8n Cloud needs nothing here.
