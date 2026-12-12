@echo off
rem Local Hy-MT3 translation server (llama.cpp llama-server, http://127.0.0.1:8090/v1).
rem Override defaults with environment variables of the same name.
setlocal
if not defined LLAMA_SERVER set "LLAMA_SERVER=%USERPROFILE%\llama.cpp\llama-server.exe"
if not defined HY_MT_MODEL set "HY_MT_MODEL=%USERPROFILE%\models\hy-mt3\Hy-MT3-1.8B-Q8_0.gguf"
if not defined HY_MT_PORT set "HY_MT_PORT=8090"
if not defined HY_MT_LOG set "HY_MT_LOG=%USERPROFILE%\llama.cpp\hy-mt3.log"
if not defined HY_MT_CORS_ORIGINS set "HY_MT_CORS_ORIGINS=http://127.0.0.1:%HY_MT_PORT%,http://localhost:%HY_MT_PORT%"
if not defined CUDA_CACHE_MAXSIZE set "CUDA_CACHE_MAXSIZE=4294967296"

"%LLAMA_SERVER%" ^
  -m "%HY_MT_MODEL%" ^
  --alias hy-mt3 ^
  --host 127.0.0.1 --port %HY_MT_PORT% ^
  -ngl 99 -c 32768 -kvu -np 8 -bs ^
  --jinja ^
  --cors-origins "%HY_MT_CORS_ORIGINS%" --no-cors-credentials ^
  --temp 0.7 --top-p 0.6 --top-k 20 --repeat-penalty 1.05 ^
  --log-file "%HY_MT_LOG%"
