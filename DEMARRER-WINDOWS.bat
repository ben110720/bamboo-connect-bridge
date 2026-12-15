@echo off
chcp 65001 >nul
title Bamboo Connect - Passerelle WhatsApp
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js n'est pas installe sur cet ordinateur.
  echo Telecharge la version LTS sur https://nodejs.org puis relance ce fichier.
  echo.
  pause
  exit /b 1
)

if not exist ".env" (
  copy ".env.example" ".env" >nul
  echo.
  echo Le fichier .env vient d'etre cree dans ce dossier.
  echo Ouvre-le avec le Bloc-notes, remplis BRIDGE_SECRET, WEBHOOK_SECRET et APP_BASE_URL,
  echo enregistre, puis relance ce fichier.
  echo.
  pause
  exit /b 0
)

if not exist "node_modules" (
  echo.
  echo Installation des composants, cela peut prendre deux minutes...
  call npm install
)

echo.
echo Demarrage de la passerelle. Garde cette fenetre ouverte.
echo.
node index.js
pause