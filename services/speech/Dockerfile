FROM python:3.11-slim
WORKDIR /service
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libgomp1 \
    && rm -rf /var/lib/apt/lists/*
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY download.py .
RUN python download.py
RUN python -c "from urllib.request import urlretrieve; urlretrieve('https://huggingface.co/Systran/faster-whisper-small/resolve/536b0662742c02347bc0e980a01041f333bce120/vocabulary.txt', '/models/whisper/vocabulary.txt')"
COPY app.py .
RUN useradd --create-home speech && chmod -R a+rX /models
USER speech
ENV OMP_NUM_THREADS=2
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]
