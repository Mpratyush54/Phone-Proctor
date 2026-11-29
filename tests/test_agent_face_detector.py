"""The desktop agent's local face detector works with the pinned OpenCV 5, which has no Haar
CascadeClassifier (found on a real laptop: every EXAM_START failed with AttributeError and the
exam stayed DEGRADED). Haar is used when present, else YuNet with the pinned model, else none:
the camera still starts and only the local face hint is skipped."""
import types

import numpy as np

from agent import remote


class FakeYuNet:
    created = []

    @classmethod
    def create(cls, model, config, size, score, nms, top_k):
        detector = cls()
        cls.created.append(model)
        return detector

    def setInputSize(self, size):
        self.size = size

    def detect(self, frame):
        return 1, np.zeros((2, 15), dtype=np.float32)


def cv2_without_haar():
    return types.SimpleNamespace(FaceDetectorYN=FakeYuNet)


def test_yunet_used_when_haar_is_missing_and_the_model_is_present(monkeypatch, tmp_path):
    model = tmp_path / remote.YUNET_FILE
    model.write_bytes(b"model")
    monkeypatch.setattr(remote, "find_yunet_model", lambda: model)
    detector = remote.face_detector(cv2_without_haar())
    assert detector is not None and detector.method == "yunet-face-presence"
    assert detector.count(np.zeros((480, 640, 3), dtype=np.uint8)) == 2


def test_no_detector_does_not_block_the_camera(monkeypatch):
    monkeypatch.setattr(remote, "find_yunet_model", lambda: None)
    assert remote.face_detector(cv2_without_haar()) is None
    sensor = remote.HaarFaceSensor()
    sensor.camera = object()
    sensor.read_frame = lambda: np.zeros((480, 640, 3), dtype=np.uint8)
    observation = sensor.sample()
    assert "face_count" not in observation and observation["method"] == "none"


def test_haar_preferred_when_available():
    class Classifier:
        def __init__(self, path):
            self.path = path

        def empty(self):
            return False

        def detectMultiScale(self, gray, **_):
            return [(0, 0, 1, 1)]

    cv2 = types.SimpleNamespace(CascadeClassifier=Classifier, data=types.SimpleNamespace(haarcascades="x/"),
                                cvtColor=lambda frame, code: frame, COLOR_BGR2GRAY=6, FaceDetectorYN=FakeYuNet)
    detector = remote.face_detector(cv2)
    assert detector.method == "haar-face-presence" and detector.count(np.zeros((4, 4, 3))) == 1


def test_model_lookup_rejects_a_file_with_the_wrong_checksum(monkeypatch, tmp_path):
    (tmp_path / remote.YUNET_FILE).write_bytes(b"not the model")
    monkeypatch.setenv("PHONE_PROCTOR_MODEL_DIR", str(tmp_path))
    found = remote.find_yunet_model()
    assert found is None or found.parent != tmp_path


def test_pinned_opencv_starts_a_sensor_detector():
    import cv2
    # Whatever OpenCV is installed, face_detector must not raise.
    remote.face_detector(cv2)
