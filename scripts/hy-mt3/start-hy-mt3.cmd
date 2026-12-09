@echo off
rem Starts a local OpenAI-compatible translation server (llama.cpp llama-server) running Tencent Hy-MT3-1.8B.
rem The plugin reaches it at http://127.0.0.1:8090/v1 with model "hy-mt3"; no API key is needed.
rem Override the defaults below with environment variables of the same name.
setlocal
if not defined LLAMA_SERVER set "LLAMA_SERVER=%USERPROFILE%\llama.cpp\llama-server.exe"
if not defined HY_MT_MODEL set "HY_MT_MODEL=%USERPROFILE%\models\hy-mt3\Hy-MT3-1.8B-Q8_0.gguf"
if not defined HY_MT_PORT set "HY_MT_PORT=8090"
if not defined HY_MT_LOG set "HY_MT_LOG=%USERPROFILE%\llama.cpp\hy-mt3.log"

rem The CUDA build JIT-compiles kernels for older GPUs (e.g. V100) on first use; a bigger cache keeps them
rem across restarts so only the very first run is slow.
if not defined CUDA_CACHE_MAXSIZE set "CUDA_CACHE_MAXSIZE=4294967296"

rem -ngl 99: whole model on the GPU (use -ngl 0 for CPU only).
rem --cors-origins: only the server's own web UI may call it from a browser; the plugin calls it from Node.
rem -c 32768 -np 4: four parallel requests with an 8192-token context each (the model's max context).
rem Sampling defaults follow the Hy-MT3 model card; the plugin also sends them per request.
"%LLAMA_SERVER%" ^
  -m "%HY_MT_MODEL%" ^
  --alias hy-mt3 ^
  --host 127.0.0.1 --port %HY_MT_PORT% ^
  -ngl 99 -c 32768 -np 4 ^
  --jinja ^
  --cors-origins http://127.0.0.1:%HY_MT_PORT% --no-cors-credentials ^
  --temp 0.7 --top-p 0.6 --top-k 20 --repeat-penalty 1.05 ^
  --log-file "%HY_MT_LOG%"
