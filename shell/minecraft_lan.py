import socket
from contextlib import suppress
from time import sleep

DESTINATION = ("224.0.2.60", 4445)
PAYLOAD = b"[MOTD]Big[/MOTD][AD]1234567890[/AD]"
INTERVAL = 1.5

with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
    sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 2)

    with suppress(KeyboardInterrupt):
        while True:
            sock.sendto(PAYLOAD, DESTINATION)
            sleep(INTERVAL)