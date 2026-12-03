"""The desktop agent falls back to DirectShow when OpenCV's default Windows backend cannot open the
webcam (seen on a real laptop: Media Foundation failed, DirectShow opened and read frames)."""
from agent import remote


class FakeCapture:
    def __init__(self, opened):
        self.opened = opened
        self.released = False

    def isOpened(self):
        return self.opened

    def release(self):
        self.released = True


class FakeCv2:
    CAP_DSHOW = 700

    def __init__(self, default_ok, dshow_ok):
        self.ok = {None: default_ok, self.CAP_DSHOW: dshow_ok}
        self.calls = []
        self.made = []

    def VideoCapture(self, index, api=None):
        self.calls.append(api)
        capture = FakeCapture(self.ok[api])
        self.made.append(capture)
        return capture


def test_default_backend_used_when_it_opens(monkeypatch):
    monkeypatch.setattr(remote.os, "name", "nt")
    cv2 = FakeCv2(default_ok=True, dshow_ok=True)
    assert remote.open_webcam(cv2) is cv2.made[0]
    assert cv2.calls == [None]


def test_falls_back_to_directshow_on_windows(monkeypatch):
    monkeypatch.setattr(remote.os, "name", "nt")
    cv2 = FakeCv2(default_ok=False, dshow_ok=True)
    camera = remote.open_webcam(cv2)
    assert camera is cv2.made[1] and cv2.calls == [None, cv2.CAP_DSHOW]
    assert cv2.made[0].released


def test_none_when_no_backend_opens(monkeypatch):
    monkeypatch.setattr(remote.os, "name", "nt")
    cv2 = FakeCv2(default_ok=False, dshow_ok=False)
    assert remote.open_webcam(cv2) is None
    assert all(capture.released for capture in cv2.made)


def test_no_directshow_outside_windows(monkeypatch):
    monkeypatch.setattr(remote.os, "name", "posix")
    cv2 = FakeCv2(default_ok=False, dshow_ok=True)
    assert remote.open_webcam(cv2) is None
    assert cv2.calls == [None]
