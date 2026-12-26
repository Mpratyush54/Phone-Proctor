# Python developer tools

Run these commands from the repository root in the project Python environment.
Using `python -m` keeps the local `ai` package on the import path.

| Task | Command | What to expect |
| --- | --- | --- |
| Check the environment | `python -m tools.diagnostics.validate_env` | Read the import results for OpenCV, MediaPipe, NumPy, scikit-learn and the local detector. |
| Inspect a trained predictor | `python -m tools.diagnostics.feature_importance` | Lists the ranked features when a trained predictor is available. |
| Run the training example | `python -m tools.training.train_model_concept` | Reads local datasets under `data/` and can overwrite `models/cheat_model_unsupervised.pkl`. |

Keep local exam data private. Use synthetic fixtures for development.
See the [design document](../docs/Software_Design_Document.md) for the training steps.
