FROM python:3.12-slim
WORKDIR /service
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
ARG MODEL_REVISION=73908c3438cf03b6a01bcb9611d62b23d0726f08
RUN python -c "from huggingface_hub import snapshot_download; snapshot_download('minishlab/potion-multilingual-128M', revision='${MODEL_REVISION}', local_dir='/models/potion', allow_patterns=['*.json','*.safetensors'])"
COPY app.py .
ENV TOKENIZERS_PARALLELISM=false OPENBLAS_NUM_THREADS=2
RUN useradd --uid 10001 --create-home embeddings
USER embeddings
CMD ["uvicorn","app:app","--host","0.0.0.0","--port","8000","--no-access-log"]
