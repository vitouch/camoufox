"""A download whose server stops sending fails instead of waiting forever.

`webdl()` fetches the browser, the fingerprint model and the GeoIP database,
the last of them during a launch. With no read timeout, a connection the
server stopped answering held that launch for good, at 0% CPU, with no error.
"""

import socket
import threading

import pytest
import requests

from camoufox import pkgman


@pytest.mark.parametrize(
    "sent",
    [b"", b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\npartial"],
    ids=["before-the-response", "mid-body"],
)
def test_a_download_that_stops_sending_fails(monkeypatch, sent):
    monkeypatch.setattr(pkgman, "DOWNLOAD_TIMEOUT_S", 0.2)
    server = socket.create_server(("127.0.0.1", 0))
    held = []

    def stall():
        conn, _ = server.accept()
        held.append(conn)
        conn.recv(65536)
        conn.sendall(sent)

    threading.Thread(target=stall, daemon=True).start()
    failures = []

    def download():
        try:
            pkgman.webdl(
                f"http://127.0.0.1:{server.getsockname()[1]}/asset",
                progress_callback=lambda done, total: None,
            )
        except requests.RequestException as error:
            failures.append(error)

    worker = threading.Thread(target=download, daemon=True)
    worker.start()
    worker.join(30)
    stalled = worker.is_alive()
    for conn in held:
        conn.close()
    server.close()

    assert not stalled, "webdl() still waited on a server that stopped sending"
    assert failures, "webdl() returned a download that never finished"
