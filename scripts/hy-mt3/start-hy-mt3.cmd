@echo off
rem Starts a local OpenAI-compatible translation server (llama.cpp llama-server) running Tencent Hy-MT3-1.8B.
rem The plugin reaches it at http://127.0.0.1:8090/v1 with model "hy-mt3"; no API key is needed.
rem Override the defaults below with environment variables of the same name.
setlocal
if not defined LLAMA_SERVER set "LLAMA_SERVER=%USERPROFILE%\llama.cpp\llama-server.exe"
if not defined HY_MT_MODEL set "HY_MT_MODEL=%USERPROFILE%\models\hy-mt3\Hy-MT3-1.8B-Q8_0.gguf"
if not defined HY_MT_PORT set "HY_MT_PORT=8090"
if not defined HY_MT_LOG set "HY_MT_LOG=%USERPROFILE%\llama.cpp\hy-mt3.log"
rem Browser origins allowed to call the server (comma-separated); add e.g. a translation extension's
rem chrome-extension://<id> here. Calls without an Origin header (the plugin, curl) are always allowed.
if not defined HY_MT_CORS_ORIGINS set "HY_MT_CORS_ORIGINS=http://127.0.0.1:%HY_MT_PORT%,http://localhost:%HY_MT_PORT%"

rem The CUDA build JIT-compiles kernels for older GPUs (e.g. V100) on first use; a bigger cache keeps them
rem across restarts so only the very first run is slow.
if not defined CUDA_CACHE_MAXSIZE set "CUDA_CACHE_MAXSIZE=4294967296"

rem -ngl 99: whole model on the GPU (use -ngl 0 for CPU only).
rem --cors-origins: only HY_MT_CORS_ORIGINS may call it from a browser; the plugin calls it from Node.
rem -bs: pick tokens on the GPU (the CPU was the bottleneck). -c 32768 -kvu -np 8: eight parallel requests sharing one 32768-token context (about 2 GB of VRAM).
rem Sampling defaults follow the Hy-MT3 model card; the plugin also sends them per request.
"%LLAMA_SERVER%" ^
  -m "%HY_MT_MODEL%" ^
  --alias hy-mt3 ^
  --host 127.0.0.1 --port %HY_MT_PORT% ^
  -ngl 99 -c 32768 -kvu -np 8 -bs ^
  --jinja ^
  --cors-origins "%HY_MT_CORS_ORIGINS%" --no-cors-credentials ^
  --temp 0.7 --top-p 0.6 --top-k 20 --repeat-penalty 1.05 ^
  --log-file "%HY_MT_LOG%"
