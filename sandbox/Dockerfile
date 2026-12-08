FROM python:3.13-slim
RUN apt-get update && apt-get install -y --no-install-recommends bash poppler-utils tesseract-ocr ffmpeg \
    && rm -rf /var/lib/apt/lists/*
COPY runner.py /runner.py
ENV OMP_THREAD_LIMIT=1
USER 65534:65534
WORKDIR /work
ENTRYPOINT []
CMD ["python3", "/runner.py"]
