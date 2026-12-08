# Starts the dev server fully detached from this shell (Windows). Log: devserver.log
$root = Split-Path -Parent $PSScriptRoot
$cmd = "cmd.exe /c `"cd /d $root && node node_modules\vite\bin\vite.js --strictPort > devserver.log 2>&1`""
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }
"started, return value $($r.ReturnValue), pid $($r.ProcessId)"
