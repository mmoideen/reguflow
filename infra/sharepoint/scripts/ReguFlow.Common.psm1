#Requires -Version 7.0
<#
    .SYNOPSIS
        Shared helpers for the ReguFlow SharePoint provisioning scripts.

    .DESCRIPTION
        Every script in infra/sharepoint/scripts imports this module so that
        prerequisite checking, connection handling, contract loading and console
        output behave identically across the whole toolchain.

        Design rules honoured here and in every calling script:
          * $ErrorActionPreference = 'Stop' - no silent partial failures.
          * All progress goes to Write-Host / Write-Verbose. Nothing is written to
            the success stream, so callers can pipe the scripts without noise.
          * Nothing is hardcoded about a tenant: URLs, tenant ids, client ids and
            service accounts are all parameters.
          * The contract (contracts/reguflow.contract.json) is the single source of
            truth. Scripts read it at run time instead of embedding column lists,
            so they cannot drift away from it.
#>

Set-StrictMode -Version 3.0

$script:MinimumPnPVersion = [version]'2.2.0'

function Write-ReguFlowBanner {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Message)
    Write-Host ''
    Write-Host "=== $Message " -ForegroundColor Cyan
}

function Write-ReguFlowStep {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Message)
    Write-Host "  - $Message" -ForegroundColor Gray
}

function Write-ReguFlowChange {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Message)
    Write-Host "  [changed] $Message" -ForegroundColor Green
}

function Write-ReguFlowUnchanged {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Message)
    Write-Host "  [ok]      $Message" -ForegroundColor DarkGray
}

function Write-ReguFlowNotice {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Message)
    Write-Host "  [note]    $Message" -ForegroundColor Yellow
}

function Confirm-ReguFlowPrerequisites {
    <#
        .SYNOPSIS
            Fails fast unless PowerShell 7+ and PnP.PowerShell >= 2.2 are present.
    #>
    [CmdletBinding()]
    param(
        [version]$MinimumVersion = $script:MinimumPnPVersion
    )

    if ($PSVersionTable.PSVersion.Major -lt 7) {
        throw "ReguFlow provisioning requires PowerShell 7 or later. Detected $($PSVersionTable.PSVersion). Install PowerShell 7 (https://aka.ms/powershell) and re-run with 'pwsh'."
    }

    $installed = Get-Module -ListAvailable -Name 'PnP.PowerShell' |
        Sort-Object -Property Version -Descending |
        Select-Object -First 1

    if ($null -eq $installed) {
        throw "The PnP.PowerShell module is not installed. Install it with: Install-Module PnP.PowerShell -MinimumVersion $MinimumVersion -Scope CurrentUser"
    }

    if ([version]$installed.Version -lt $MinimumVersion) {
        throw "PnP.PowerShell $($installed.Version) is installed but ReguFlow requires $MinimumVersion or later. Update it with: Update-Module PnP.PowerShell -Scope CurrentUser"
    }

    Import-Module -Name 'PnP.PowerShell' -MinimumVersion $MinimumVersion -ErrorAction Stop
    Write-ReguFlowUnchanged "PnP.PowerShell $($installed.Version) (>= $MinimumVersion required)"
    Write-ReguFlowUnchanged "PowerShell $($PSVersionTable.PSVersion)"
}

function Connect-ReguFlowSite {
    <#
        .SYNOPSIS
            Opens an interactive PnP connection, reusing an existing one when it
            already points at the requested site (keeps chained scripts to a
            single sign-in prompt).
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$SiteUrl,
        [string]$TenantId,
        [string]$ClientId,
        [switch]$Force
    )

    $uri = $null
    if (-not [uri]::TryCreate($SiteUrl, [System.UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -ne 'https') {
        throw "SiteUrl must be an absolute https URL, for example https://contoso.sharepoint.com/sites/RegulatoryAffairs. Received: '$SiteUrl'."
    }

    $current = $null
    try { $current = Get-PnPConnection -ErrorAction Stop } catch { $current = $null }

    if (-not $Force -and $null -ne $current -and $current.Url.TrimEnd('/') -ieq $SiteUrl.TrimEnd('/')) {
        Write-ReguFlowUnchanged "Reusing the existing PnP connection to $SiteUrl"
        return
    }

    if ([string]::IsNullOrWhiteSpace($ClientId)) {
        Write-ReguFlowNotice 'No -ClientId supplied. PnP.PowerShell 2.x will fall back to its built-in multi-tenant Entra application, which many tenants block and which PnP.PowerShell 3.x removes entirely. Register an app and pass -ClientId for a supportable deployment.'
    }

    $connectArgs = @{
        Url         = $SiteUrl
        Interactive = $true
        ErrorAction = 'Stop'
    }
    if (-not [string]::IsNullOrWhiteSpace($ClientId)) { $connectArgs['ClientId'] = $ClientId }
    if (-not [string]::IsNullOrWhiteSpace($TenantId)) { $connectArgs['Tenant'] = $TenantId }

    Write-ReguFlowStep "Connecting interactively to $SiteUrl (a browser window will open)"
    Connect-PnPOnline @connectArgs
    Write-ReguFlowChange "Connected to $SiteUrl"
}

function Get-ReguFlowContractPath {
    <#
        .SYNOPSIS
            Resolves the default path to contracts/reguflow.contract.json relative
            to this module (infra/sharepoint/scripts -> repository root).
    #>
    [CmdletBinding()]
    param()
    return (Join-Path -Path $PSScriptRoot -ChildPath '../../../contracts/reguflow.contract.json')
}

function Get-ReguFlowContract {
    <#
        .SYNOPSIS
            Loads the canonical contract as nested hashtables (-AsHashtable keeps
            optional-key probing honest via ContainsKey).
    #>
    [CmdletBinding()]
    param(
        [string]$ContractPath
    )

    if ([string]::IsNullOrWhiteSpace($ContractPath)) {
        $ContractPath = Get-ReguFlowContractPath
    }

    if (-not (Test-Path -LiteralPath $ContractPath)) {
        throw "Contract not found at '$ContractPath'. The contract is the canonical schema for ReguFlow; pass -ContractPath if the repository layout differs."
    }

    $contract = Get-Content -LiteralPath $ContractPath -Raw | ConvertFrom-Json -AsHashtable

    foreach ($required in @('lists', 'libraries', 'roles')) {
        if (-not $contract.ContainsKey($required)) {
            throw "Contract at '$ContractPath' is missing the required '$required' section."
        }
    }

    Write-ReguFlowUnchanged "Contract $($contract.contractVersion) loaded from $(Resolve-Path -LiteralPath $ContractPath)"
    return $contract
}

function Get-ReguFlowContainer {
    <#
        .SYNOPSIS
            Returns every provisioned container (the three lists plus the library)
            as a single collection, so callers can treat them uniformly.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][hashtable]$Contract
    )
    return @($Contract.lists) + @($Contract.libraries)
}

function Get-ReguFlowContainerTitleMap {
    <#
        .SYNOPSIS
            Maps a contract key (DocumentRegistry) to its SharePoint title
            (Document Registry). The roles[].listPermissions blocks are keyed by
            the former and every PnP cmdlet wants the latter.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][hashtable]$Contract
    )
    $map = @{}
    foreach ($container in (Get-ReguFlowContainer -Contract $Contract)) {
        $map[$container.key] = $container.title
    }
    return $map
}

function Test-ReguFlowListExists {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Title)

    # Get-PnPList returns $null for a missing list unless
    # -ThrowExceptionIfListNotFound is used, but the try/catch also covers a
    # server-side exception (for example a permission error) turning into a
    # terminating error under $ErrorActionPreference = 'Stop'.
    try {
        $list = Get-PnPList -Identity $Title -ErrorAction SilentlyContinue
        return ($null -ne $list)
    }
    catch {
        Write-Verbose "Lookup of list '$Title' failed: $($_.Exception.Message)"
        return $false
    }
}

function Get-ReguFlowSiteGroup {
    <#
        .SYNOPSIS
            Returns a SharePoint group or $null. Get-PnPGroup raises a terminating
            error for a missing group, which -ErrorAction SilentlyContinue does not
            suppress, so the existence check has to be a try/catch.
    #>
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Title)

    try {
        return (Get-PnPGroup -Identity $Title -ErrorAction Stop)
    }
    catch {
        Write-Verbose "Group '$Title' not found: $($_.Exception.Message)"
        return $null
    }
}

function Test-ReguFlowContainerReady {
    <#
        .SYNOPSIS
            Confirms a list exists before a script tries to configure it.
        .DESCRIPTION
            Under -WhatIf the provisioning template has not been applied, so on a
            fresh site the lists legitimately do not exist yet. In that case the
            missing list is reported and skipped so that a full dry run of
            Deploy-ReguFlow.ps1 completes end to end. Outside a dry run a missing
            list is a real failure.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Title,
        [switch]$IsDryRun
    )

    if (Test-ReguFlowListExists -Title $Title) { return $true }

    if ($IsDryRun) {
        Write-ReguFlowNotice "'$Title' does not exist yet; skipping (dry run before the provisioning template has been applied)."
        return $false
    }

    throw "List '$Title' does not exist. Run Deploy-ReguFlow.ps1 (which applies the provisioning template) before this script."
}

Export-ModuleMember -Function @(
    'Write-ReguFlowBanner',
    'Write-ReguFlowStep',
    'Write-ReguFlowChange',
    'Write-ReguFlowUnchanged',
    'Write-ReguFlowNotice',
    'Confirm-ReguFlowPrerequisites',
    'Connect-ReguFlowSite',
    'Get-ReguFlowContractPath',
    'Get-ReguFlowContract',
    'Get-ReguFlowContainer',
    'Get-ReguFlowContainerTitleMap',
    'Test-ReguFlowListExists',
    'Get-ReguFlowSiteGroup',
    'Test-ReguFlowContainerReady'
)
