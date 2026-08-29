#Requires -Version 7.0
<#
    .SYNOPSIS
        Tears down the ReguFlow SharePoint artefacts. DEV AND TEST ONLY.

    .DESCRIPTION
        Removes the lists, the library and (optionally) the SharePoint groups and
        custom role definitions created by Deploy-ReguFlow.ps1.

        THIS SCRIPT IS DELIBERATELY HARD TO RUN.

          * ConfirmImpact is High, so with the default $ConfirmPreference every
            deletion prompts.
          * It refuses to do anything at all unless the caller passes
            -IUnderstandThisDeletesData. There is no default, no environment
            variable and no config file that can supply that switch on the
            caller's behalf.
          * It refuses unless -ExpectedSiteUrl is passed AND matches -SiteUrl.
          * It refuses to destroy a populated Audit Log unless
            -IAcceptAuditLogDestruction is also passed.
          * Lists are RECYCLED (recoverable from the site recycle bin) unless
            -PermanentlyDelete is passed. Unrecoverable deletion is never the
            default path.
          * Groups and role definitions are left alone unless explicitly requested,
            because they may be shared with something else on the site.

        WHY TWO MORE GATES THAN A CONFIRMATION PROMPT
        ============================================
        -Confirm:$false suppresses every ShouldProcess prompt in one token. That is
        a legitimate thing for automation to want, and it means the prompt is not a
        control at all against the case that matters: a single copy-pasted command
        line, run against production instead of the dev site it was written for,
        destroying a seven-year regulatory audit record that no recycle bin holds
        long enough to matter.

        A prompt cannot defend against that, because the prompt is what the person
        was trying to get rid of. Two things can:

          * -ExpectedSiteUrl makes the caller TYPE the target twice. It cannot be
            suppressed by a preference variable, it is not satisfied by any default,
            and a command line copied from a dev runbook fails against production
            on the mismatch rather than succeeding on it.
          * The Audit Log item-count gate makes the size of what is being destroyed
            part of the decision. Under the threshold - a freshly provisioned or
            lightly exercised dev site - nothing extra is needed. Over it, the run
            stops and names the number, and only -IAcceptAuditLogDestruction gets
            past it.

        Neither gate can be satisfied by accident, which is the entire point.

        Deletion order is the reverse of provisioning: the library and the child
        lists go first, then Document Registry. SharePoint refuses to delete a list
        that is still the target of a lookup with an enforced relationship, and
        Review Assignments carries exactly such a lookup.

    .PARAMETER SiteUrl
        Absolute URL of the site to tear down.

    .PARAMETER ExpectedSiteUrl
        Required. Must equal -SiteUrl (compared case-insensitively, ignoring a
        trailing slash). Echoing the target back is the one check a blanket
        -Confirm:$false cannot switch off.

    .PARAMETER IUnderstandThisDeletesData
        Required. Without it the script exits with an error and changes nothing.

    .PARAMETER IAcceptAuditLogDestruction
        Required when the Audit Log holds more than -AuditLogItemThreshold items.
        The Audit Log is the 7-year compliance record (PRD 8.5); a populated one is
        not something a teardown should be able to remove as a side effect of
        cleaning up a site.

    .PARAMETER AuditLogItemThreshold
        How many Audit Log items count as "a dev site that has been clicked
        around in" rather than "a record". Defaults to 25.

    .PARAMETER PermanentlyDelete
        Delete lists outright instead of sending them to the site recycle bin.

    .PARAMETER RemoveSharePointGroups
        Also delete the five SharePoint groups named in the contract.

    .PARAMETER RemoveRoleDefinitions
        Also delete the two custom ReguFlow role definitions.

    .EXAMPLE
        ./Remove-ReguFlow.ps1 -SiteUrl https://contoso.sharepoint.com/sites/ReguFlowDev -WhatIf
        Shows exactly what would be removed. Safe: -WhatIf changes nothing, and the
        missing -IUnderstandThisDeletesData switch would have stopped it anyway.

    .EXAMPLE
        ./Remove-ReguFlow.ps1 -SiteUrl         https://contoso.sharepoint.com/sites/ReguFlowDev `
                              -ExpectedSiteUrl https://contoso.sharepoint.com/sites/ReguFlowDev `
                              -ClientId        00000000-0000-0000-0000-000000000000 `
                              -IUnderstandThisDeletesData
        Prompts for confirmation before each deletion, and stops before touching an
        Audit Log holding more than 25 items.

    .NOTES
        Required role: site collection administrator.
#>
[CmdletBinding(SupportsShouldProcess, ConfirmImpact = 'High')]
param(
    [Parameter(Mandatory)]
    [ValidateNotNullOrEmpty()]
    [string]$SiteUrl,

    [string]$ExpectedSiteUrl,

    [string]$TenantId,

    [string]$ClientId,

    [switch]$IUnderstandThisDeletesData,

    [switch]$IAcceptAuditLogDestruction,

    [ValidateRange(0, 100000)]
    [int]$AuditLogItemThreshold = 25,

    [switch]$PermanentlyDelete,

    [switch]$RemoveSharePointGroups,

    [switch]$RemoveRoleDefinitions,

    [string]$ContractPath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0

Import-Module -Name (Join-Path -Path $PSScriptRoot -ChildPath 'ReguFlow.Common.psm1') -Force -ErrorAction Stop

$script:CustomRoleDefinitions = @(
    'ReguFlow Contribute (Own Items Only)',
    'ReguFlow Audit Writer'
)

try {
    Write-ReguFlowBanner 'ReguFlow teardown'

    if (-not $IUnderstandThisDeletesData) {
        throw @'
Refusing to run.

Remove-ReguFlow.ps1 permanently changes a SharePoint site: it deletes the Document
Registry, Review Assignments, Audit Log, ReguFlow System State and the eCTD
Documents library, including every item and file in them.

If that is genuinely what you want in a dev or test environment, re-run with the
explicit acknowledgement switch AND the target site echoed back:

    ./Remove-ReguFlow.ps1 -SiteUrl <url> -ExpectedSiteUrl <the same url> -IUnderstandThisDeletesData

Add -WhatIf first to see exactly what would be removed.
'@
    }

    # The site-echo gate. Deliberately not a ShouldProcess prompt: -Confirm:$false
    # turns every prompt off in one token, and the failure this defends against is
    # a command line that was written for a dev site and run against production.
    if ([string]::IsNullOrWhiteSpace($ExpectedSiteUrl)) {
        throw @"
Refusing to run: -ExpectedSiteUrl was not supplied.

This script deletes a seven-year regulatory audit record. Confirmation prompts do
not protect against the case that matters, because -Confirm:`$false removes them
all at once. So the target has to be typed twice:

    -SiteUrl         $SiteUrl
    -ExpectedSiteUrl $SiteUrl

Re-run with both. If the two do not match, nothing happens.
"@
    }

    $normalisedSite = $SiteUrl.TrimEnd('/')
    $normalisedExpected = $ExpectedSiteUrl.TrimEnd('/')
    if ($normalisedSite -ine $normalisedExpected) {
        throw @"
Refusing to run: -ExpectedSiteUrl does not match -SiteUrl.

    -SiteUrl         $SiteUrl
    -ExpectedSiteUrl $ExpectedSiteUrl

Nothing has been changed. This is exactly the check working: one of those two is
not the site you meant. Decide which, then re-run with both spelled the same.
"@
    }
    Write-ReguFlowUnchanged "Target site echoed back and matched: $normalisedSite"

    Confirm-ReguFlowPrerequisites
    $contract = Get-ReguFlowContract -ContractPath $ContractPath
    Connect-ReguFlowSite -SiteUrl $SiteUrl -TenantId $TenantId -ClientId $ClientId

    # Reverse of provisioning order: library and child lists first, Document
    # Registry last, because of the enforced lookup relationships.
    $containers = @(Get-ReguFlowContainer -Contract $contract)
    [array]::Reverse($containers)

    # ------------------------------------------------------------------
    # Report before touching anything, so the confirmation prompt is informed.
    # ------------------------------------------------------------------
    Write-ReguFlowBanner "What exists on $SiteUrl"
    $present = [System.Collections.Generic.List[object]]::new()
    foreach ($container in $containers) {
        $list = Get-PnPList -Identity $container.title -ErrorAction SilentlyContinue
        if ($null -eq $list) {
            Write-ReguFlowUnchanged "$($container.title): not present"
            continue
        }
        $count = $list.ItemCount
        Write-Host ("  {0,-22} {1,7} item(s)" -f $container.title, $count) -ForegroundColor Yellow
        $present.Add([pscustomobject]@{ Title = $container.title; ItemCount = $count })
    }

    if ($present.Count -eq 0) {
        Write-ReguFlowUnchanged 'Nothing to remove.'
        exit 0
    }

    # ------------------------------------------------------------------
    # The Audit Log gate. It runs before anything is deleted, and before the
    # first ShouldProcess prompt, so it cannot be waved through by -Confirm:$false
    # or by a person clicking Yes five times in a row.
    # ------------------------------------------------------------------
    $auditList = @($contract.lists | Where-Object { $_.key -eq 'AuditLog' }) | Select-Object -First 1
    if ($null -ne $auditList) {
        $auditEntry = @($present | Where-Object { $_.Title -eq $auditList.title }) | Select-Object -First 1
        if ($null -ne $auditEntry) {
            $auditCount = [int]$auditEntry.ItemCount
            if ($auditCount -gt $AuditLogItemThreshold) {
                if (-not $IAcceptAuditLogDestruction) {
                    throw @"
Refusing to run: '$($auditList.title)' holds $auditCount items.

That is over the -AuditLogItemThreshold of $AuditLogItemThreshold, so this is not
an empty dev list - it is a populated compliance record. PRD 8.5 requires the
ReguFlow audit trail to be retained for seven years, and the recycle bin is not a
retention policy.

If you have decided this really is a disposable environment, say so explicitly:

    -IAcceptAuditLogDestruction

Nothing has been changed.
"@
                }
                Write-ReguFlowNotice "-IAcceptAuditLogDestruction supplied: proceeding to remove '$($auditList.title)' and its $auditCount item(s). This is the 7-year compliance record."
            }
            else {
                Write-ReguFlowUnchanged "'$($auditList.title)' holds $auditCount item(s), at or under the threshold of $AuditLogItemThreshold."
            }
        }
    }

    $mode = if ($PermanentlyDelete) { 'PERMANENTLY DELETE' } else { 'recycle (recoverable from the site recycle bin)' }
    Write-ReguFlowNotice "Mode: $mode"

    # ------------------------------------------------------------------
    # Delete.
    # ------------------------------------------------------------------
    Write-ReguFlowBanner 'Removing lists'
    foreach ($entry in $present) {
        $action = if ($PermanentlyDelete) { "Permanently delete list and all $($entry.ItemCount) item(s)" }
                  else { "Recycle list and all $($entry.ItemCount) item(s)" }

        if (-not $PSCmdlet.ShouldProcess("$SiteUrl -> $($entry.Title)", $action)) {
            Write-ReguFlowUnchanged "$($entry.Title): left in place"
            continue
        }

        if ($PermanentlyDelete) {
            Remove-PnPList -Identity $entry.Title -Force
        }
        else {
            Remove-PnPList -Identity $entry.Title -Recycle -Force
        }
        Write-ReguFlowChange "$($entry.Title) removed ($mode)"
    }

    # ------------------------------------------------------------------
    # Optional: SharePoint groups.
    # ------------------------------------------------------------------
    if ($RemoveSharePointGroups) {
        Write-ReguFlowBanner 'Removing SharePoint groups'
        foreach ($role in $contract.roles) {
            $group = Get-ReguFlowSiteGroup -Title $role.sharePointGroup
            if ($null -eq $group) {
                Write-ReguFlowUnchanged "$($role.sharePointGroup): not present"
                continue
            }
            if ($PSCmdlet.ShouldProcess("$SiteUrl -> $($role.sharePointGroup)", 'Delete SharePoint group')) {
                Remove-PnPGroup -Identity $role.sharePointGroup -Force
                Write-ReguFlowChange "Group '$($role.sharePointGroup)' removed"
            }
        }
    }
    else {
        Write-ReguFlowUnchanged 'SharePoint groups left in place (-RemoveSharePointGroups not supplied)'
    }

    # ------------------------------------------------------------------
    # Optional: custom role definitions.
    # ------------------------------------------------------------------
    if ($RemoveRoleDefinitions) {
        Write-ReguFlowBanner 'Removing custom role definitions'
        foreach ($roleName in $script:CustomRoleDefinitions) {
            $definition = Get-PnPRoleDefinition | Where-Object { $_.Name -eq $roleName } | Select-Object -First 1
            if ($null -eq $definition) {
                Write-ReguFlowUnchanged "$roleName : not present"
                continue
            }
            if ($PSCmdlet.ShouldProcess("$SiteUrl -> $roleName", 'Delete role definition')) {
                Remove-PnPRoleDefinition -Identity $roleName -Force
                Write-ReguFlowChange "Role definition '$roleName' removed"
            }
        }
    }
    else {
        Write-ReguFlowUnchanged 'Custom role definitions left in place (-RemoveRoleDefinitions not supplied)'
    }

    Write-ReguFlowBanner 'Teardown complete'
    if (-not $PermanentlyDelete) {
        Write-ReguFlowNotice 'Lists were recycled, not destroyed. Restore them from Site contents -> Recycle bin, or empty the recycle bin to reclaim the storage.'
    }
}
catch {
    Write-Host ''
    Write-Host "ReguFlow teardown FAILED: $($_.Exception.Message)" -ForegroundColor Red
    Write-Verbose "Stack trace:`n$($_.ScriptStackTrace)"
    exit 1
}

exit 0
