@echo off
rem Ярлык «Загрузка из Pinterest» — запускает консольную утилиту загрузки каталога NailMood.
rem Пути абсолютные, не зависят от текущего каталога.
chcp 65001 >nul
title Загрузка из Pinterest - NailMood
cd /d E:\nails
E:\nails\.venv311\Scripts\python.exe -m tools.pinterest_loader
echo.
pause