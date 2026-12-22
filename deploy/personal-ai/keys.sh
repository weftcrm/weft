#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
set -eu
umask 077
cd "${EXECUTOR_DIR:?absolute installation directory}"
mkdir gateway client
openssl rand -hex 32 > gateway/bearer
if [ ! -e storage.key ]; then openssl rand 32 > storage.key; fi
openssl req -x509 -newkey rsa:3072 -nodes -days 730 -subj /CN=Executor-CA \
  -keyout ca.key -out gateway/ca.crt
issue() {
  openssl req -new -newkey rsa:3072 -nodes -subj "/CN=$2" -keyout "$1.key" -out request.csr
  printf '%s\n' "extendedKeyUsage=$3" "subjectAltName=DNS:$2" > extensions
  openssl x509 -req -in request.csr -CA gateway/ca.crt -CAkey ca.key -CAcreateserial \
    -days 365 -extfile extensions -out "$1.crt"
  rm request.csr extensions
}
issue gateway/server "${EXECUTOR_HOST:?executor DNS name}" serverAuth
issue client/client weft-client clientAuth
cat gateway/ca.crt client/client.crt client/client.key | openssl base64 -A > client/tls
mv gateway/ca.srl .
