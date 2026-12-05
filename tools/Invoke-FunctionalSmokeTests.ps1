[CmdletBinding()]
param(
    [string]$BasePath = (Join-Path $env:LOCALAPPDATA "Ailirag\onec_llm_subsystem\functional-test-base"),
    [int]$TimeoutSeconds = 180,
    # HTTP-публикация стенда этому набору не нужна: обращения к провайдеру идут
    # из 1С к локальному mock-сервису. Ключ принимается по контракту workflow.
    [switch]$SkipHttp
)

$ErrorActionPreference = "Stop"

$repositoryPath = Split-Path $PSScriptRoot -Parent
$buildPath = Join-Path $repositoryPath ".build\functional-tests"
$resultFile = Join-Path $buildPath "smoke-result.txt"
$serverScript = Join-Path $repositoryPath "tests\mock-provider\server.mjs"
$lintBridgeScript = Join-Path $repositoryPath "tools\mcp-bsl-lint-bridge\server.mjs"
$modeRunner = Join-Path $PSScriptRoot "Invoke-1CFunctionalTestMode.ps1"

function Assert-KnowledgeBundleHelpRegistration {
    $catalogRoot = Join-Path $repositoryPath "cfe llm\Catalogs"
    $ownerPath = Join-Path $catalogRoot "AI_НаборыЗнаний.xml"
    $helpRoot = Join-Path $catalogRoot "AI_НаборыЗнаний\Ext"
    $descriptorPath = Join-Path $helpRoot "Help.xml"
    $pagePath = Join-Path $helpRoot "Help\ru.html"

    foreach ($path in @($ownerPath, $descriptorPath, $pagePath)) {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
            throw "Knowledge bundles F1 help file is missing: $path"
        }
    }

    [xml]$owner = Get-Content -Raw -LiteralPath $ownerPath -Encoding UTF8
    $include = $owner.SelectSingleNode(
        "/*[local-name()='MetaDataObject']/*[1]/*[local-name()='Properties']/*[local-name()='IncludeHelpInContents']")
    if ($null -eq $include -or ([string]$include.InnerText).Trim().ToLowerInvariant() -ne "true") {
        throw "Knowledge bundles F1 help is not enabled on the catalog owner."
    }

    [xml]$descriptor = Get-Content -Raw -LiteralPath $descriptorPath -Encoding UTF8
    $ruPage = @($descriptor.SelectNodes("/*[local-name()='Help']/*[local-name()='Page']")) |
        Where-Object { ([string]$_.InnerText).Trim() -eq "ru" }
    if (@($ruPage).Count -ne 1) {
        throw "Knowledge bundles F1 help descriptor does not declare the ru page exactly once."
    }

    $plainText = ((Get-Content -Raw -LiteralPath $pagePath -Encoding UTF8) -replace "<[^>]+>", "").Trim()
    if ($plainText.Length -le 40) {
        throw "Knowledge bundles F1 help page is empty."
    }
}

function Assert-EmbeddedHelpAndGuidesContract {
    $extensionRoot = Join-Path $repositoryPath "cfe llm"
    $helpPages = @(
        Get-ChildItem -LiteralPath $extensionRoot -Recurse -File -Filter "ru.html" |
            Where-Object { ($_.FullName -replace '\\', '/') -match '/Ext/Help/ru\.html$' }
    )
    if ($helpPages.Count -lt 26) {
        throw "Expected at least 26 embedded F1 help pages in cfe llm, found $($helpPages.Count)."
    }

    $retiredPhrases = @(
        "Требовать подтверждение (пока не поддерживается)",
        "векторизуется только в одну из них",
        "хранятся в карточке провайдера",
        "права пользователя на исходные объекты не проверяются"
    )
    foreach ($page in $helpPages) {
        $text = Get-Content -Raw -LiteralPath $page.FullName -Encoding UTF8
        if ($text -notmatch 'data-mark="onec-help-link-fix"') {
            throw "Embedded F1 help page is missing onec-help-link-fix script: $($page.FullName)"
        }
        foreach ($retired in $retiredPhrases) {
            if ($text.Contains($retired)) {
                throw "Embedded F1 help page contains outdated text '$retired': $($page.FullName)"
            }
        }
    }

    $requiredFacts = @(
        @{ Path = "Subsystems\LLM\Ext\Help\ru.html"; Text = "AI_СекретыПодключений" },
        @{ Path = "CommonForms\AI_НастройкиПодсистемы\Ext\Help\ru.html"; Text = "Отключить проверку сертификатов TLS" },
        @{ Path = "Catalogs\AI_Провайдеры\Ext\Help\ru.html"; Text = "AI_СекретыПодключений" },
        @{ Path = "Catalogs\AI_RAG\Ext\Help\ru.html"; Text = "AI_СекретыПодключений" },
        @{ Path = "Catalogs\AI_RAGКоллекции\Ext\Help\ru.html"; Text = "AI_RAG.ACL" },
        @{ Path = "Catalogs\AI_ПрофилиMCP\Ext\Help\ru.html"; Text = "Требовать подтверждение пользователя" },
        @{ Path = "DataProcessors\AI_ЧатПоДаннымБазы\Ext\Help\ru.html"; Text = "Подтвердить выполнение" },
        @{ Path = "Catalogs\AI_МестаЗапускаСценариев\Ext\Help\ru.html"; Text = "Запретить прямую запись мимо формы" }
    )
    foreach ($check in $requiredFacts) {
        $fullPath = Join-Path $extensionRoot $check.Path
        $text = Get-Content -Raw -LiteralPath $fullPath -Encoding UTF8
        if (-not $text.Contains($check.Text)) {
            throw "Embedded F1 help page is missing required v1.2 fact '$($check.Text)': $fullPath"
        }
    }

    $guidesDir = Join-Path $repositoryPath "tests\web-ui\guides"
    foreach ($scenario in @("security-settings-and-secrets", "mcp-write-confirmation", "safe-scenario-launch")) {
        $passportFile = Join-Path $guidesDir "$scenario.guide.json"
        $scriptFile = Join-Path $guidesDir "$scenario.mjs"
        foreach ($f in @($passportFile, $scriptFile)) {
            if (-not (Test-Path -LiteralPath $f -PathType Leaf)) {
                throw "User guide file is missing: $f"
            }
        }
        $passport = Get-Content -Raw -LiteralPath $passportFile -Encoding UTF8 | ConvertFrom-Json
        if ([int]$passport.schemaVersion -ne 1 -or @($passport.tasks).Count -eq 0 -or @($passport.help).Count -eq 0) {
            throw "User guide passport has invalid schemaVersion/tasks/help: $passportFile"
        }
    }
}

function Assert-McpSecretAccessContract {
    $restrictedRoles = @("AI_ПользовательLLM", "AI_АнализДанныхАгентом")
    foreach ($role in $restrictedRoles) {
        $rightsPath = Join-Path $repositoryPath "cfe llm\Roles\$role\Ext\Rights.xml"
        [xml]$rights = Get-Content -Raw -LiteralPath $rightsPath -Encoding UTF8
        $secretRight = $rights.SelectSingleNode(
            "//*[local-name()='object'][*[local-name()='name']='InformationRegister.AI_СекретыMCP']")
        if ($null -ne $secretRight) {
            throw "Role $role must not read the MCP secret register: $rightsPath"
        }
    }

    $administratorRightsPath = Join-Path $repositoryPath `
        "cfe llm\Roles\AI_АдминистраторMCP\Ext\Rights.xml"
    [xml]$administratorRights = Get-Content -Raw -LiteralPath $administratorRightsPath -Encoding UTF8
    $administratorSecretRight = $administratorRights.SelectSingleNode(
        "//*[local-name()='object'][*[local-name()='name']='InformationRegister.AI_СекретыMCP']")
    if ($null -eq $administratorSecretRight) {
        throw "MCP administrator has no access to the MCP secret register."
    }

    $modulePath = Join-Path $repositoryPath "cfe llm\CommonModules\AI_MCPСекреты.xml"
    [xml]$module = Get-Content -Raw -LiteralPath $modulePath -Encoding UTF8
    $properties = $module.SelectSingleNode(
        "//*[local-name()='CommonModule']/*[local-name()='Properties']")
    $server = $properties.SelectSingleNode("*[local-name()='Server']").InnerText.Trim().ToLowerInvariant()
    $serverCall = $properties.SelectSingleNode("*[local-name()='ServerCall']").InnerText.Trim().ToLowerInvariant()
    $privileged = $properties.SelectSingleNode("*[local-name()='Privileged']").InnerText.Trim().ToLowerInvariant()
    if ($server -ne "true" -or $serverCall -ne "false" -or $privileged -ne "false") {
        throw "AI_MCPСекреты must be server-only, unavailable for client server calls, and not metadata-privileged."
    }

    $moduleSourcePath = Join-Path $repositoryPath `
        "cfe llm\CommonModules\AI_MCPСекреты\Ext\Module.bsl"
    $moduleSource = Get-Content -Raw -LiteralPath $moduleSourcePath -Encoding UTF8
    if ($moduleSource -notmatch 'УстановитьПривилегированныйРежим\(Истина\)' -or
        $moduleSource -notmatch 'УстановитьПривилегированныйРежим\(ИсходныйРежим\)') {
        throw "AI_MCPСекреты must bracket secret storage access with a restored privileged mode."
    }
}

function Assert-ConnectionSecretAccessContract {
    $restrictedRoles = @(
        "AI_ПользовательLLM",
        "AI_АнализДанныхАгентом",
        "AI_АдминистраторMCP",
        "AI_КонсольЗапросов"
    )
    $protectedObjects = @(
        "InformationRegister.AI_СекретыПодключений",
        "Constant.AI_ОтключитьПроверкуСертификатовTLS",
        "Constant.AI_РазрешитьПроизвольныеФоновыеЗадания"
    )
    foreach ($role in $restrictedRoles) {
        $rightsPath = Join-Path $repositoryPath "cfe llm\Roles\$role\Ext\Rights.xml"
        [xml]$rights = Get-Content -Raw -LiteralPath $rightsPath -Encoding UTF8
        $setNewNode = $rights.SelectSingleNode("/*[local-name()='Rights']/*[local-name()='setForNewObjects']")
        if ($null -eq $setNewNode -or $setNewNode.InnerText.Trim().ToLowerInvariant() -ne "false") {
            throw "Role $role must keep setForNewObjects=false: $rightsPath"
        }
        foreach ($objName in $protectedObjects) {
            $node = $rights.SelectSingleNode(
                "//*[local-name()='object'][*[local-name()='name']='$objName']")
            if ($null -ne $node) {
                throw "Role $role must not have rights on ${objName}: $rightsPath"
            }
        }
    }

    $adminRightsPath = Join-Path $repositoryPath "cfe llm\Roles\AI_ПолныеПрава\Ext\Rights.xml"
    [xml]$adminRights = Get-Content -Raw -LiteralPath $adminRightsPath -Encoding UTF8
    $adminSetNew = $adminRights.SelectSingleNode("/*[local-name()='Rights']/*[local-name()='setForNewObjects']")
    if ($null -eq $adminSetNew -or $adminSetNew.InnerText.Trim().ToLowerInvariant() -ne "true") {
        throw "Role AI_ПолныеПрава must keep setForNewObjects=true: $adminRightsPath"
    }

    $modulePath = Join-Path $repositoryPath "cfe llm\CommonModules\AI_СекретыПодключений.xml"
    [xml]$module = Get-Content -Raw -LiteralPath $modulePath -Encoding UTF8
    $properties = $module.SelectSingleNode(
        "//*[local-name()='CommonModule']/*[local-name()='Properties']")
    $server = $properties.SelectSingleNode("*[local-name()='Server']").InnerText.Trim().ToLowerInvariant()
    $serverCall = $properties.SelectSingleNode("*[local-name()='ServerCall']").InnerText.Trim().ToLowerInvariant()
    $privileged = $properties.SelectSingleNode("*[local-name()='Privileged']").InnerText.Trim().ToLowerInvariant()
    if ($server -ne "true" -or $serverCall -ne "false" -or $privileged -ne "false") {
        throw "AI_СекретыПодключений must be server-only, unavailable for client server calls, and not metadata-privileged."
    }

    $moduleSourcePath = Join-Path $repositoryPath `
        "cfe llm\CommonModules\AI_СекретыПодключений\Ext\Module.bsl"
    $moduleSource = Get-Content -Raw -LiteralPath $moduleSourcePath -Encoding UTF8
    if ($moduleSource -notmatch 'УстановитьПривилегированныйРежим\(Истина\)' -or
        $moduleSource -notmatch 'УстановитьПривилегированныйРежим\(ИсходныйРежим\)') {
        throw "AI_СекретыПодключений must bracket privileged storage access with a restored privileged mode."
    }
}

function Assert-QueryConsoleExtractionContract {
    $dpRoot = Join-Path $repositoryPath "cfe llm\DataProcessors"
    $consoleOwner = Join-Path $dpRoot "AI_КонсольЗапросов.xml"
    $consoleHelpXml = Join-Path $dpRoot "AI_КонсольЗапросов\Ext\Help.xml"
    $consoleHelpPage = Join-Path $dpRoot "AI_КонсольЗапросов\Ext\Help\ru.html"
    foreach ($path in @($consoleOwner, $consoleHelpXml, $consoleHelpPage)) {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
            throw "AI_КонсольЗапросов required file is missing: $path"
        }
    }
    $legacyConsoleForm = Join-Path $dpRoot "AI_ЧатПоДаннымБазы\Forms\Форма.xml"
    if (Test-Path -LiteralPath $legacyConsoleForm -PathType Leaf) {
        throw "Legacy query console form must be removed from AI_ЧатПоДаннымБазы: $legacyConsoleForm"
    }
    foreach ($role in @("AI_ПользовательLLM", "AI_АнализДанныхАгентом", "AI_АдминистраторMCP")) {
        $rightsPath = Join-Path $repositoryPath "cfe llm\Roles\$role\Ext\Rights.xml"
        [xml]$rights = Get-Content -Raw -LiteralPath $rightsPath -Encoding UTF8
        $node = $rights.SelectSingleNode(
            "//*[local-name()='object'][*[local-name()='name']='DataProcessor.AI_КонсольЗапросов']")
        if ($null -ne $node) {
            throw "Role $role must not have rights on DataProcessor.AI_КонсольЗапросов: $rightsPath"
        }
    }
}

function Wait-MockProvider {
    param([int]$Seconds)

    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        try {
            $response = Invoke-RestMethod -Uri "http://127.0.0.1:18081/health" -TimeoutSec 1
            if ($response.status -eq "ok") {
                return
            }
        } catch {
            Start-Sleep -Milliseconds 250
        }
    }
    throw "Mock provider did not become ready on 127.0.0.1:18081."
}

function Wait-LintBridge {
    param([int]$Seconds)

    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        try {
            $response = Invoke-RestMethod -Uri "http://127.0.0.1:18789/health" -TimeoutSec 1
            if ($response.ok -eq $true) {
                return
            }
        } catch {
            Start-Sleep -Milliseconds 250
        }
    }
    throw "BSL lint MCP bridge did not become ready on 127.0.0.1:18789."
}

$baseFullPath = [System.IO.Path]::GetFullPath($BasePath)
Assert-KnowledgeBundleHelpRegistration
Assert-EmbeddedHelpAndGuidesContract
Assert-McpSecretAccessContract
Assert-ConnectionSecretAccessContract
Assert-QueryConsoleExtractionContract
if (-not (Test-Path -LiteralPath (Join-Path $baseFullPath "1Cv8.1CD"))) {
    throw "Functional test base does not exist. Run tools\Initialize-FunctionalTestEnvironment.ps1 first."
}
New-Item -ItemType Directory -Path $buildPath -Force | Out-Null

$mockProcess = $null
$ownsMockProcess = $false
$lintBridgeProcess = $null
$ownsLintBridge = $false
try {
    try {
        Wait-MockProvider 1
    } catch {
        $node = (Get-Command node -ErrorAction Stop).Source
        $stdout = Join-Path $buildPath "mock-provider.stdout.log"
        $stderr = Join-Path $buildPath "mock-provider.stderr.log"
        $mockProcess = Start-Process -FilePath $node `
            -ArgumentList "`"$serverScript`"" `
            -WorkingDirectory (Split-Path $serverScript -Parent) `
            -WindowStyle Hidden `
            -RedirectStandardOutput $stdout `
            -RedirectStandardError $stderr `
            -PassThru
        $ownsMockProcess = $true
        Wait-MockProvider 10
    }

    try {
        Wait-LintBridge 1
    } catch {
        $node = (Get-Command node -ErrorAction Stop).Source
        $lintStdout = Join-Path $buildPath "lint-bridge.stdout.log"
        $lintStderr = Join-Path $buildPath "lint-bridge.stderr.log"
        $prevLintPort = $env:MCP_BSL_LINT_PORT
        $env:MCP_BSL_LINT_PORT = "18789"
        try {
            $lintBridgeProcess = Start-Process -FilePath $node `
                -ArgumentList "`"$lintBridgeScript`"" `
                -WorkingDirectory (Split-Path $lintBridgeScript -Parent) `
                -WindowStyle Hidden `
                -RedirectStandardOutput $lintStdout `
                -RedirectStandardError $lintStderr `
                -PassThru
        } finally {
            $env:MCP_BSL_LINT_PORT = $prevLintPort
        }
        $ownsLintBridge = $true
        Wait-LintBridge 10
    }

    Remove-Item -LiteralPath $resultFile -Force -ErrorAction SilentlyContinue
    $testOutput = Join-Path $buildPath "smoke-com.stdout.log"
    $testError = Join-Path $buildPath "smoke-com.stderr.log"
    Remove-Item -LiteralPath $testOutput,$testError -Force -ErrorAction SilentlyContinue
    $testArguments = "-NoProfile -ExecutionPolicy Bypass -File `"$modeRunner`" " +
        "-BasePath `"$baseFullPath`" -Mode smoke -ResultPath `"$resultFile`""
    $testProcess = Start-Process -FilePath "powershell.exe" `
        -ArgumentList $testArguments `
        -WindowStyle Hidden `
        -RedirectStandardOutput $testOutput `
        -RedirectStandardError $testError `
        -PassThru
    if (-not $testProcess.WaitForExit($TimeoutSeconds * 1000)) {
        Stop-Process -Id $testProcess.Id -Force -ErrorAction SilentlyContinue
        throw "Functional smoke tests exceeded timeout of $TimeoutSeconds seconds."
    }
    $testProcess.WaitForExit()
    if (-not (Test-Path -LiteralPath $resultFile)) {
        throw "Test runner did not create result file. See $testError"
    }

    $resultLines = Get-Content -LiteralPath $resultFile -Encoding UTF8
    $resultLines | ForEach-Object { Write-Host $_ }
    if ($resultLines[0] -ne "OK") {
        throw "Functional smoke tests failed. See $resultFile"
    }
    $knowledgeBundleResult = @(
        $resultLines | Where-Object { $_ -like "PASS|knowledge_bundles|*" }
    )
    if ($knowledgeBundleResult.Count -ne 1) {
        throw "Knowledge bundles test did not run exactly once. See $resultFile"
    }
    $openWebUiResult = @($resultLines | Where-Object { $_ -like "PASS|openwebui_sync|*" })
    if ($openWebUiResult.Count -ne 1) {
        throw "Open WebUI synchronization test must pass exactly once."
    }
    $mcpResult = @($resultLines | Where-Object { $_ -like "PASS|mcp_integration|*" })
    if ($mcpResult.Count -ne 1) {
        throw "MCP integration test did not run exactly once. See $resultFile"
    }
    $securityHardeningResult = @($resultLines | Where-Object { $_ -like "PASS|security_hardening|*" })
    if ($securityHardeningResult.Count -ne 1) {
        throw "Security hardening test did not run exactly once. See $resultFile"
    }
    $agentDataResult = @($resultLines | Where-Object { $_ -like "PASS|metadata_and_queries|*" })
    if ($agentDataResult.Count -ne 1) {
        throw "Agent metadata/query/navigation contract test did not run exactly once. See $resultFile"
    }
    $sprint2Result = @($resultLines | Where-Object { $_ -like "PASS|sprint2_contracts|*" })
    if ($sprint2Result.Count -ne 1) {
        throw "Sprint 2 contracts test did not run exactly once. See $resultFile"
    }
    $sprint3Result = @($resultLines | Where-Object { $_ -like "PASS|sprint3_contracts|*" })
    if ($sprint3Result.Count -ne 1) {
        throw "Sprint 3 contracts test did not run exactly once. See $resultFile"
    }
} finally {
    if ($ownsLintBridge -and $lintBridgeProcess -and -not $lintBridgeProcess.HasExited) {
        Stop-Process -Id $lintBridgeProcess.Id -Force -ErrorAction SilentlyContinue
    }
    if ($ownsMockProcess -and $mockProcess -and -not $mockProcess.HasExited) {
        Stop-Process -Id $mockProcess.Id -Force -ErrorAction SilentlyContinue
    }
}

Write-Host ""
Write-Host "[OK] Functional smoke tests passed."
