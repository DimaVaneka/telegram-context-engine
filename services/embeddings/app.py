from contextlib import asynccontextmanager
from typing import Annotated

import numpy as np
from fastapi import FastAPI
from model2vec import StaticModel
from pydantic import BaseModel, Field

MODEL = "minishlab/potion-multilingual-128M@73908c3438cf03b6a01bcb9611d62b23d0726f08"
DIMENSIONS = 256
model = None


@asynccontextmanager
async def lifespan(app):
    global model
    model = StaticModel.from_pretrained("/models/potion")
    model.encode(["Прогрев модели"])
    yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None)


class EmbedRequest(BaseModel):
    texts: Annotated[list[Annotated[str, Field(min_length=1, max_length=5000)]], Field(min_length=1, max_length=256)]


@app.get("/health")
def health():
    return {"ready": model is not None, "model": MODEL, "dimensions": DIMENSIONS}


@app.post("/embed")
def embed(request: EmbedRequest):
    values = np.asarray(model.encode(request.texts), dtype=np.float32)
    norms = np.linalg.norm(values, axis=1, keepdims=True)
    values = values / np.maximum(norms, 1e-12)
    return {"model": MODEL, "dimensions": DIMENSIONS, "vectors": values.tolist()}
