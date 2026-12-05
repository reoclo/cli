FROM alpine:3.22
RUN apk add --no-cache iproute2 libgcc libstdc++
COPY vpn-linux /usr/local/bin/vpn-linux
COPY wireguard-go /usr/local/bin/wireguard-go
RUN chmod 755 /usr/local/bin/vpn-linux /usr/local/bin/wireguard-go
ENTRYPOINT ["/usr/local/bin/vpn-linux"]
