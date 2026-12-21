#!/bin/sh
# Send a Wake-on-LAN magic packet to xoxo (wired NIC eno1). Run on the same LAN.
MAC="${1:-1c:69:7a:64:72:2d}"
exec python3 -c 'import socket,sys
s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM)
s.setsockopt(socket.SOL_SOCKET,socket.SO_BROADCAST,1)
s.sendto(b"\xff"*6+bytes.fromhex(sys.argv[1].replace(":",""))*16,("255.255.255.255",9))' "$MAC"
