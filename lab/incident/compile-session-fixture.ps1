# Compile the test-only fixture against the dependencies shipped in the app JAR.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$repository = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$archive = Join-Path $repository 'build/libs/Geumpumta-Backend-0.0.1-SNAPSHOT.jar'
$mainClasses = Join-Path $repository 'build/classes/java/main'
$testClasses = Join-Path $repository 'build/classes/java/test'
$source = Join-Path $repository 'src/test/java/lab/rank/SessionTimingFixture.java'
$tempRoot = [System.IO.Path]::GetTempPath()
$libs = [System.IO.Directory]::CreateDirectory((Join-Path $tempRoot ('rank-fixture-' + [guid]::NewGuid()))).FullName
try {
    $zip = [System.IO.Compression.ZipFile]::OpenRead($archive)
    try {
        foreach ($entry in $zip.Entries) {
            if ($entry.FullName.StartsWith('BOOT-INF/lib/') -and $entry.Name.EndsWith('.jar')) {
                [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $libs $entry.Name))
            }
        }
    } finally { $zip.Dispose() }
    & javac --release 21 -proc:none -encoding UTF-8 -cp "$mainClasses;$libs/*" -d $testClasses $source
    if ($LASTEXITCODE -ne 0) { throw "javac failed: $LASTEXITCODE" }
} finally {
    $target = (Resolve-Path -LiteralPath $libs).Path
    if ([System.IO.Path]::GetDirectoryName($target) -eq $tempRoot.TrimEnd('\') -and [System.IO.Path]::GetFileName($target).StartsWith('rank-fixture-')) {
        Remove-Item -LiteralPath $target -Recurse -Force
    }
}
