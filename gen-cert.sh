#!/usr/bin/env bash
# Usage: ./gen-cert.sh [extra LAN IP of this computer, e.g. 192.168.1.20]
# Makes a private CA + server cert (valid for emulator, localhost, LAN IP).
set -e; cd "$(dirname "$0")"; mkdir -p certs; cd certs
SAN="DNS:localhost,IP:127.0.0.1,IP:10.0.2.2${1:+,IP:$1}"
openssl req -x509 -newkey rsa:2048 -nodes -days 365 -keyout ca.key -out ca.pem -subj "/CN=QazvuWork Mock CA" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj "/CN=localhost" 2>/dev/null
printf "subjectAltName=$SAN\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n" > ext.cnf
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 365 -out server.pem -extfile ext.cnf 2>/dev/null
echo "Certificates created. SAN: $SAN"
