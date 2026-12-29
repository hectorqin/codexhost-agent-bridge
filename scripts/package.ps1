$ErrorActionPreference = 'Stop'
$source = Join-Path $PSScriptRoot '..'
$files = @('manifest.json','backend.mjs','network.mjs','provision.mjs','page.mjs','style.css','bridge.mjs','agentdock-client.mjs',
    'event-queue.mjs','thread-context.mjs','webhook.mjs','install.mjs','dot/manifest.json','dot/plugin.mjs','dot/bridge-client.mjs')
$dest = Join-Path $source 'agent-bridge.zip'
$temp = $dest + '.' + [guid]::NewGuid() + '.tmp'
$archive = [IO.Compression.ZipFile]::Open($temp, 'Create')
try {
    foreach ($file in $files) {
        $path = Join-Path $source $file
        if ($file.EndsWith('.mjs')) {
            & node --check $path
            if ($LASTEXITCODE) { throw $file }
        }
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $path, $file)
    }
} finally { $archive.Dispose() }
[IO.File]::Move($temp, $dest, $true)
Get-Item $dest | Select-Object Name,Length
