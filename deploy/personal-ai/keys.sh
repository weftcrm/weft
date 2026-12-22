#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
set -eu
umask 077
cd "${EXECUTOR_DIR:?absolute installation directory}"
mkdir gateway client
openssl rand -hex 32 > gateway/bearer
if [ ! -e storage.key ]; then openssl rand 32 > storage.key; fi
printf '%s\n' '[req]' 'distinguished_name=names' '[names]' '[ca]' \
  'basicConstraints=critical,CA:TRUE,pathlen:0' \
  'keyUsage=critical,keyCertSign,cRLSign' 'subjectKeyIdentifier=hash' > ca.cnf
openssl req -config ca.cnf -extensions ca -x509 -newkey rsa:3072 -nodes -days 730 -subj /CN=Executor-CA \
  -keyout ca.key -out gateway/ca.crt
rm ca.cnf
issue() {
  openssl req -new -newkey rsa:3072 -nodes -subj "/CN=$2" -keyout "$1.key" -out request.csr
  printf '%s\n' "basicConstraints=critical,CA:FALSE" "keyUsage=critical,digitalSignature,keyEncipherment" \
    "subjectKeyIdentifier=hash" "authorityKeyIdentifier=keyid:always" \
    "extendedKeyUsage=$3" "subjectAltName=DNS:$2" > extensions
  openssl x509 -req -in request.csr -CA gateway/ca.crt -CAkey ca.key -CAcreateserial \
    -days 365 -extfile extensions -out "$1.crt"
  rm request.csr extensions
}
issue gateway/server "${EXECUTOR_HOST:?executor DNS name}" serverAuth
issue client/client weft-client clientAuth
cat gateway/ca.crt client/client.crt client/client.key | openssl base64 -A > client/tls
mv gateway/ca.srl .
