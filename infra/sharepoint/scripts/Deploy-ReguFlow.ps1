#Requires -Version 7.0
<#
    .SYNOPSIS
        Provisions the ReguFlow SharePoint foundation (PRD section 7, Phase 1).

    .DESCRIPTION
        Applies infra/sharepoint/templates/reguflow-provisioning.xml to a
        SharePoint Online site, then applies indexes, provisions and verifies the
        five Entra role groups, applies permissions, and (optionally) imports
        sample data, by calling the sibling scripts in this folder.

        The script is idempotent. Re-running it:
          * re-applies the PnP template, which updates rather than duplicates
            existing lists, fields and views;
          * skips list/field creation that is already in place;
          * skips permission and index work that already matches the contract;
          * skips seed rows whose DocumentID already exists.

        Everything mutating is wrapped in ShouldProcess, so -WhatIf performs a
        complete dry run: it connects, validates the template against the PnP
        schema, reports what exists today, and changes nothing.

    .PARAMETER SiteUrl
        Absolute URL of the target SharePoint site, e.g.
        https://contoso.sharepoint.com/sites/RegulatoryAffairs

    .PARAMETER TenantId
        Entra tenant id (GUID) or tenant domain. Optional; passed to
        Connect-PnPOnline as -Tenant when supplied.

    .PARAMETER ClientId
        Client id of the Entra app registration used for the interactive sign-in.
        Strongly recommended: PnP.PowerShell 3.x removes the built-in fallback app
        and many tenants block it today.

    .PARAMETER ServiceAccountUpn
        UPN of the ReguFlow service account that runs the Power Automate flows.
        When supplied it is granted the least-privilege 'ReguFlow Audit Writer'
        role on the Audit Log list. When omitted, that grant is skipped with a
        warning and must be applied later.

    .PARAMETER GroupOwner
        UPNs to own the five Entra role groups. Supply them and New-ReguFlowGroups.ps1
        CREATES any missing group as a private, guest-free Microsoft 365 group.
        Omit them and it runs in -VerifyOnly mode: it still fails the deployment if
        an existing role group is Public or admits guests, but it creates nothing.

    .PARAMETER SkipGroupProvisioning
        Skip the Entra role-group step entirely. Use it only where group lifecycle
        is genuinely owned elsewhere AND that owner verifies join policy, because
        skipping it means nothing in this deployment checks whether
        Regulatory-Directors is a group any employee can join.

    .PARAMETER AllowSecurityGroups
        Passed through to New-ReguFlowGroups.ps1. Accepts pure security groups
        instead of Microsoft 365 groups, at the cost of role resolution in the
        canvas app. See that script's help before using it.

    .PARAMETER SkipSampleData
        Do not import the seed data (document registry, review assignments and
        system state). Always pass this in production.

    .PARAMETER WhatIf
        Provided by [CmdletBinding(SupportsShouldProcess)]. It is deliberately not
        redeclared in the param block: PowerShell adds -WhatIf (and -Confirm)
        automatically, and declaring a second [switch]$WhatIf would collide with
        the common parameter and break every invocation.

    .EXAMPLE
        ./Deploy-ReguFlow.ps1 -SiteUrl https://contoso.sharepoint.com/sites/RegulatoryAffairs -ClientId 00000000-0000-0000-0000-000000000000 -WhatIf

    .EXAMPLE
        ./Deploy-ReguFlow.ps1 -SiteUrl https://contoso.sharepoint.com/sites/RegulatoryAffairs `
                              -TenantId contoso.onmicrosoft.com `
                              -ClientId 00000000-0000-0000-0000-000000000000 `
                              -ServiceAccountUpn svc-reguflow@contoso.com `
                              -SkipSampleData

    .NOTES
        Required roles: site collection administrator on the target site (to break
        role inheritance and create role definitions). Disabling guest sharing
        additionally requires SharePoint Administrator and is reported as a manual
        post-deployment step - see the note printed at the end of a successful run.
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory, HelpMessage = 'Absolute https URL of the target SharePoint site.')]
    [ValidateNotNullOrEmpty()]
    [string]$SiteUrl,

    [string]$TenantId,

    [string]$ClientId,

    [string]$ServiceAccountUpn,

    [string[]]$GroupOwner = @(),

    [switch]$SkipGroupProvisioning,

    [switch]$AllowSecurityGroups,

    [switch]$SkipSampleData,

    [string]$TemplatePath = (Join-Path -Path $PSScriptRoot -ChildPath '../templates/reguflow-provisioning.xml'),

    [string]$ContractPath,

    [string]$SeedPath,

    [string]$ReviewAssignmentsSeedPath,

    [string]$SystemStateSeedPath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0

Import-Module -Name (Join-Path -Path $PSScriptRoot -ChildPath 'ReguFlow.Common.psm1') -Force -ErrorAction Stop

function Invoke-ReguFlowChildScript {
    <#
        .SYNOPSIS
            Runs a sibling script and turns a non-zero exit code into a terminating
            error, so a failure half way through the chain stops the deployment
            instead of being reported as success.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][hashtable]$Arguments
    )

    if (-not (Test-Path -LiteralPath $Path)) {
        throw "Expected sibling script '$Path' is missing."
    }

    $global:LASTEXITCODE = 0
    & $Path @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$(Split-Path -Path $Path -Leaf) exited with code $LASTEXITCODE."
    }
}

try {
    Write-ReguFlowBanner 'ReguFlow deployment - prerequisites'
    Confirm-ReguFlowPrerequisites

    if (-not (Test-Path -LiteralPath $TemplatePath)) {
        throw "Provisioning template not found at '$TemplatePath'."
    }
    $resolvedTemplate = (Resolve-Path -LiteralPath $TemplatePath).Path
    Write-ReguFlowUnchanged "Template $resolvedTemplate"

    $contract = Get-ReguFlowContract -ContractPath $ContractPath
    $containers = Get-ReguFlowContainer -Contract $contract

    Write-ReguFlowBanner 'Connecting'
    Connect-ReguFlowSite -SiteUrl $SiteUrl -TenantId $TenantId -ClientId $ClientId

    # ------------------------------------------------------------------
    # Validate the template against the PnP provisioning schema before we
    # touch the site. Read-PnPSiteTemplate deserialises and schema-validates;
    # a malformed or schema-invalid template fails here rather than half way
    # through creating lists.
    # ------------------------------------------------------------------
    Write-ReguFlowBanner 'Validating the provisioning template'
    $parsed = Read-PnPSiteTemplate -Path $resolvedTemplate
    $templateListCount = @($parsed.Lists).Count
    Write-ReguFlowUnchanged "Template parsed and schema-validated: $templateListCount list instance(s), $(@($parsed.Security.SiteGroups).Count) site group(s)"
    if ($templateListCount -ne $containers.Count) {
        throw "Template declares $templateListCount containers but the contract declares $($containers.Count). Refusing to deploy a template that disagrees with contracts/reguflow.contract.json."
    }

    # ------------------------------------------------------------------
    # Pre-flight inventory. Idempotency here is informational: it tells the
    # operator whether this run is a create or an update before anything
    # changes, and it is what -WhatIf reports.
    # ------------------------------------------------------------------
    Write-ReguFlowBanner 'Pre-flight inventory'
    foreach ($container in $containers) {
        if (Test-ReguFlowListExists -Title $container.title) {
            $existingFields = @(Get-PnPField -List $container.title | Select-Object -ExpandProperty InternalName)
            $missing = @($container.columns | Where-Object { $existingFields -notcontains $_.name } | ForEach-Object { $_.name })
            if ($missing.Count -eq 0) {
                Write-ReguFlowUnchanged "$($container.title) exists with all $($container.columns.Count) contract columns"
            }
            else {
                Write-ReguFlowStep "$($container.title) exists; $($missing.Count) column(s) to add: $($missing -join ', ')"
            }
        }
        else {
            Write-ReguFlowStep "$($container.title) does not exist yet; it will be created"
        }
    }

    # ------------------------------------------------------------------
    # Apply the template.
    # ------------------------------------------------------------------
    Write-ReguFlowBanner 'Applying the provisioning template'
    if ($PSCmdlet.ShouldProcess($SiteUrl, "Apply PnP provisioning template '$resolvedTemplate'")) {
        Invoke-PnPSiteTemplate -Path $resolvedTemplate
        Write-ReguFlowChange 'Provisioning template applied'
    }
    else {
        Write-ReguFlowNotice 'Skipped (WhatIf): the template was validated but not applied.'
    }

    # ------------------------------------------------------------------
    # Post-apply verification against the contract. Skipped under -WhatIf,
    # where nothing was created and every check would fail by design.
    # ------------------------------------------------------------------
    if (-not $WhatIfPreference) {
        Write-ReguFlowBanner 'Verifying provisioned schema against the contract'
        $problems = [System.Collections.Generic.List[string]]::new()
        foreach ($container in $containers) {
            if (-not (Test-ReguFlowListExists -Title $container.title)) {
                $problems.Add("List '$($container.title)' was not created.")
                continue
            }
            $actualFields = @(Get-PnPField -List $container.title | Select-Object -ExpandProperty InternalName)
            foreach ($column in $container.columns) {
                if ($actualFields -notcontains $column.name) {
                    $problems.Add("Column '$($column.name)' is missing from '$($container.title)'.")
                }
            }
            Write-ReguFlowUnchanged "$($container.title): $($container.columns.Count) contract column(s) verified"
        }
        if ($problems.Count -gt 0) {
            throw "Schema verification failed:`n  $($problems -join "`n  ")"
        }
    }

    # ------------------------------------------------------------------
    # Indexes, then role groups, then permissions, then sample data. Order
    # matters: indexes before permissions so the lookup/threshold guarantees
    # exist before the lists are opened up; role groups before permissions
    # because Set-ReguFlowPermissions.ps1 maps those groups into the SharePoint
    # groups it grants; and sample data last so it lands under the final
    # permission model.
    # ------------------------------------------------------------------
    $childCommon = @{
        SiteUrl  = $SiteUrl
        TenantId = $TenantId
        ClientId = $ClientId
        WhatIf   = $WhatIfPreference
    }
    if (-not [string]::IsNullOrWhiteSpace($ContractPath)) { $childCommon['ContractPath'] = $ContractPath }

    Write-ReguFlowBanner 'Applying indexes'
    Invoke-ReguFlowChildScript -Path (Join-Path -Path $PSScriptRoot -ChildPath 'Add-ReguFlowIndexes.ps1') -Arguments $childCommon

    # ------------------------------------------------------------------
    # Entra role groups. Membership of these groups IS ReguFlow's authorisation
    # model, so their join policy is a deployment-time control, not an identity
    # team's private business. With -GroupOwner the missing ones are created
    # private and guest-free; without it the step still fails the deployment
    # when an existing role group is public or admits guests.
    # ------------------------------------------------------------------
    if ($SkipGroupProvisioning) {
        Write-ReguFlowBanner 'Entra role groups'
        Write-ReguFlowNotice 'Skipped: -SkipGroupProvisioning was supplied. Nothing in this deployment has checked whether the five role groups are private. A public Microsoft 365 group named Regulatory-Directors is self-service Full Control over the submission record - verify it another way.'
    }
    else {
        Write-ReguFlowBanner 'Entra role groups'
        $groupArgs = $childCommon.Clone()
        if ($GroupOwner.Count -gt 0) {
            $groupArgs['Owners'] = $GroupOwner
        }
        else {
            $groupArgs['VerifyOnly'] = $true
            Write-ReguFlowNotice 'No -GroupOwner supplied: the role groups are verified, not created. Pass -GroupOwner <upn>[,<upn>] to have missing groups created private and guest-free.'
        }
        if ($AllowSecurityGroups) { $groupArgs['AllowSecurityGroups'] = $true }
        Invoke-ReguFlowChildScript -Path (Join-Path -Path $PSScriptRoot -ChildPath 'New-ReguFlowGroups.ps1') -Arguments $groupArgs
    }

    Write-ReguFlowBanner 'Applying permissions'
    $permissionArgs = $childCommon.Clone()
    if (-not [string]::IsNullOrWhiteSpace($ServiceAccountUpn)) {
        $permissionArgs['ServiceAccountUpn'] = $ServiceAccountUpn
    }
    Invoke-ReguFlowChildScript -Path (Join-Path -Path $PSScriptRoot -ChildPath 'Set-ReguFlowPermissions.ps1') -Arguments $permissionArgs

    if ($SkipSampleData) {
        Write-ReguFlowBanner 'Sample data'
        Write-ReguFlowUnchanged 'Skipped: -SkipSampleData was supplied.'
    }
    else {
        Write-ReguFlowBanner 'Importing sample data'
        $seedArgs = @{
            SiteUrl  = $SiteUrl
            TenantId = $TenantId
            ClientId = $ClientId
            WhatIf   = $WhatIfPreference
        }
        if (-not [string]::IsNullOrWhiteSpace($SeedPath)) { $seedArgs['SeedPath'] = $SeedPath }
        if (-not [string]::IsNullOrWhiteSpace($ReviewAssignmentsSeedPath)) { $seedArgs['ReviewAssignmentsSeedPath'] = $ReviewAssignmentsSeedPath }
        if (-not [string]::IsNullOrWhiteSpace($SystemStateSeedPath)) { $seedArgs['SystemStateSeedPath'] = $SystemStateSeedPath }
        if (-not [string]::IsNullOrWhiteSpace($ContractPath)) { $seedArgs['ContractPath'] = $ContractPath }
        Invoke-ReguFlowChildScript -Path (Join-Path -Path $PSScriptRoot -ChildPath 'Import-SampleData.ps1') -Arguments $seedArgs
    }

    Write-ReguFlowBanner 'Deployment complete'
    Write-ReguFlowNotice 'Manual step still required (needs the SharePoint Administrator role, not just site admin):'
    Write-Host '      Connect-PnPOnline -Url https://<tenant>-admin.sharepoint.com -Interactive -ClientId <appId>' -ForegroundColor Yellow
    Write-Host "      Set-PnPTenantSite -Identity $SiteUrl -SharingCapability Disabled" -ForegroundColor Yellow
    Write-ReguFlowNotice 'PRD 8.1 requires guest access to be disabled on this site. It is a tenant-scoped setting and cannot be expressed in a web-scoped provisioning template, so it is not silently assumed to be in place.'
    Write-Host ''
    Write-Host 'ReguFlow SharePoint foundation is ready.' -ForegroundColor Green
}
catch {
    Write-Host ''
    Write-Host "ReguFlow deployment FAILED: $($_.Exception.Message)" -ForegroundColor Red
    if ($null -ne $_.ScriptStackTrace) {
        Write-Verbose "Stack trace:`n$($_.ScriptStackTrace)"
    }
    Write-Host 'Nothing was rolled back. The scripts are idempotent: fix the cause and re-run the same command.' -ForegroundColor Red
    exit 1
}

exit 0
