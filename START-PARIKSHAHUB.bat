@echo off
REM One-click start for ParikshaHub on Windows (needs Docker Desktop).
cd /d "%~dp0"
echo ============================================
echo   ParikshaHub - starting (first run: 5-15 min)
echo ============================================

docker info >nul 2>&1
if not errorlevel 1 goto dockerok
echo Starting Docker Desktop (can take 1-2 minutes)...
start "" "C:\Program Files\Docker\Docker\Docker Desktop.exe"
:waitdocker
timeout /t 5 /nobreak >nul
docker info >nul 2>&1
if errorlevel 1 goto waitdocker
:dockerok
echo Docker is running.

echo Building and starting all services (log: start-log.txt)...
docker compose up -d --build > start-log.txt 2>&1
if errorlevel 1 (
  type start-log.txt
  echo.
  echo *** START FAILED - see start-log.txt ***
  pause
  exit /b 1
)
docker compose ps >> start-log.txt 2>&1

echo Waiting for demo data to load (watch below; ends with "Demo ready")...
:waitseed
timeout /t 10 /nobreak >nul
docker compose logs seeder > seeder-log.txt 2>&1
findstr /C:"Demo ready" /C:"already present" seeder-log.txt >nul
if not errorlevel 1 goto ready
docker compose ps -a seeder > seeder-state.txt 2>&1
findstr /I /C:"Exited" seeder-state.txt >nul
if errorlevel 1 goto stillloading
type seeder-log.txt
echo *** Seeder stopped before finishing - see seeder-log.txt ***
pause
exit /b 1
:stillloading
echo   ...still loading
goto waitseed
:ready
echo.
echo   ParikshaHub is ready:  http://localhost:8080
echo   Demo logins are on the Sign in page.
start "" http://localhost:8080
pause
