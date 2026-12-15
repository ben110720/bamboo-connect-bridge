@echo off
chcp 65001 >nul
title Bamboo Connect - Adresse publique (ngrok)
cd /d "%~dp0"

if exist "%~dp0ngrok.exe" (
  set NGROK=%~dp0ngrok.exe
) else (
  set NGROK=ngrok
)

%NGROK% version >nul 2>nul
if errorlevel 1 (
  echo.
  echo ngrok est introuvable.
  echo 1. Cree un compte gratuit sur https://ngrok.com
  echo 2. Telecharge ngrok pour Windows et place ngrok.exe dans ce dossier
  echo 3. Recupere ta cle sur https://dashboard.ngrok.com/get-started/your-authtoken
  echo 4. Ouvre une invite de commandes ici et lance : ngrok config add-authtoken TA_CLE
  echo.
  pause
  exit /b 1
)

echo.
set /p DOMAINE=Ton domaine gratuit ngrok (ex: bamboo-xxx.ngrok-free.app) : 
echo.
echo Adresse publique : https://%DOMAINE%
echo Laisse cette fenetre ouverte tant que la passerelle doit etre joignable.
echo.
%NGROK% http --url=https://%DOMAINE% 3000
pause