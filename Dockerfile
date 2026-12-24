FROM python:3.14-slim
WORKDIR /app
COPY server.py library_store.py app.js index.html style.css vendor.js ZXING-BROWSER-LICENSE.txt ZXING-LIBRARY-LICENSE.txt ./
COPY assets/reading-passbook-logo.webp assets/reading-tree.webp ./assets/
ENV PYTHONUNBUFFERED=1 PORT=8000 READING_DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8000
CMD ["python", "server.py"]
