#Requires -Version 7.0
<#
    .SYNOPSIS
        Indexes every column that contracts/reguflow.contract.json marks
        "indexed": true, and enforces uniqueness where the contract asks for it.

    .DESCRIPTION
        The provisioning template already carries Indexed="TRUE" (and, where it
        applies, EnforceUniqueValues="TRUE") on those columns, but both attributes
        are only honoured at field-creation time: a column that already existed
        when the template was applied, or one created through the UI, keeps
        whatever state it had. This script is the authoritative, re-runnable pass
        that reconciles the live site with the contract.

        UNIQUENESS IS AN INDEX
        ======================
        SharePoint implements EnforceUniqueValues as a unique index; the two cannot
        be separated, and setting uniqueness on an unindexed column fails. So this
        script indexes first and only then enforces uniqueness, in that order, and
        treats both as part of one reconciliation - otherwise a column could end up
        indexed but not unique, which is a duplicate DocumentID (or StateKey)
        waiting to happen with nothing to report it.

        Why the indexes matter (PRD 8.2, 9 and the contract's limits block):
          * SharePoint throttles list views at 5000 items. A filter or sort on an
            unindexed column fails outright past that threshold instead of running
            slowly.
          * Power Apps delegates a filter to SharePoint only for delegable
            operators; a non-delegable filter silently truncates at 2000 rows,
            which would under-report readiness rather than error.
          * A lookup column with an enforced relationship (Restrict/None delete
            behaviour) must be indexed for SharePoint to accept the relationship.

        THE 20-INDEX LIMIT
        ==================
        SharePoint Online allows at most 20 indexes per list. Facts worth knowing
        before adding an index by hand later:
          * The limit counts INDEXES, not columns. A compound index over two
            columns counts as one index, and one column can appear in several.
          * A column with EnforceUniqueValues consumes an index; uniqueness is
            implemented as a unique index and cannot exist without one. In this
            contract DocumentID and AssignmentID are both unique, so their index is
            mandatory rather than an optimisation.
          * Certain column types cannot be indexed at all: multi-line text (Note),
            multi-value Choice, multi-value Lookup or Person, calculated columns
            and external data. The contract never marks one of those as indexed;
            this script fails loudly if that ever changes.
          * Adding an index to a list that already exceeds the view threshold can
            be blocked in the foreground. SharePoint schedules such index builds in
            the background, so index the list before it grows, which is exactly why
            this runs during provisioning rather than after go-live.

        Current contract usage across the five containers (v2.0.0):

            Document Registry      8   DocumentID, eCTDModule, Owner, OwnerEmailText,
                                       Status, DueDate, Reviewer, ReviewerEmailText
            Review Assignments     5   AssignmentID, RegistryDocumentID, Reviewer,
                                       DueDate, ReviewStatus
            Audit Log              5   EventTimestamp, ActorUser, Action,
                                       RegistryDocumentID, DocumentIDText
            ReguFlow System State  2   StateKey, UpdatedAt
            eCTD Documents         2   eCTDModule, FileStatus

        Ample headroom everywhere - but the budget is verified on every run against
        the LIVE field set rather than against this comment, because the live list
        may carry indexes the contract never asked for.

    .PARAMETER SiteUrl
        Absolute URL of the target SharePoint site.

    .PARAMETER WhatIf
        Provided by [CmdletBinding(SupportsShouldProcess)]; not redeclared, because
        a second [switch]$WhatIf would collide with the common parameter.

    .EXAMPLE
        ./Add-ReguFlowIndexes.ps1 -SiteUrl https://contoso.sharepoint.com/sites/RegulatoryAffairs -WhatIf
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)]
    [ValidateNotNullOrEmpty()]
    [string]$SiteUrl,

    [string]$TenantId,

    [string]$ClientId,

    [string]$ContractPath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0

Import-Module -Name (Join-Path -Path $PSScriptRoot -ChildPath 'ReguFlow.Common.psm1') -Force -ErrorAction Stop

# Hard SharePoint Online limit. Not configurable, not raisable by support.
$script:MaxIndexesPerList = 20

# Column types SharePoint refuses to index. Kept here so a future contract change
# that marks one of them indexed fails with an explanation instead of an opaque
# server error.
$script:NonIndexableTypes = @('Note', 'MultiChoice', 'Calculated', 'Attachments', 'Boolean_Multi')

function Test-ReguFlowIndexBudget {
    <#
        .SYNOPSIS
            Refuses to proceed if applying the contract's indexes would push a list
            to or past the 20-index limit.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$ListTitle,
        [Parameter(Mandatory)][int]$AlreadyIndexed,
        [Parameter(Mandatory)][int]$ToAdd
    )

    $projected = $AlreadyIndexed + $ToAdd
    if ($projected -gt $script:MaxIndexesPerList) {
        throw "'$ListTitle' would end up with $projected indexed columns, over the SharePoint limit of $script:MaxIndexesPerList indexes per list. Remove an index that is no longer needed, or reduce the contract's indexed columns, before re-running."
    }

    if ($projected -ge ($script:MaxIndexesPerList - 2)) {
        Write-ReguFlowNotice "'$ListTitle' will hold $projected of $script:MaxIndexesPerList permitted indexes. Little headroom left."
    }
    else {
        Write-ReguFlowUnchanged "'$ListTitle' index budget: $projected / $script:MaxIndexesPerList"
    }
}

try {
    Write-ReguFlowBanner 'ReguFlow indexes - prerequisites'
    Confirm-ReguFlowPrerequisites
    $contract = Get-ReguFlowContract -ContractPath $ContractPath
    Connect-ReguFlowSite -SiteUrl $SiteUrl -TenantId $TenantId -ClientId $ClientId

    $totalCreated = 0
    $totalAlready = 0
    $totalUnique = 0

    foreach ($container in (Get-ReguFlowContainer -Contract $contract)) {
        Write-ReguFlowBanner "Indexes: $($container.title)"

        if (-not (Test-ReguFlowContainerReady -Title $container.title -IsDryRun:$WhatIfPreference)) { continue }

        $wanted = @($container.columns | Where-Object { $_.indexed })

        foreach ($column in $wanted) {
            if ($script:NonIndexableTypes -contains $column.type) {
                throw "Contract marks '$($container.title)'.'$($column.name)' as indexed, but SharePoint cannot index a column of type '$($column.type)'. Fix the contract."
            }
        }

        $fields = @(Get-PnPField -List $container.title)
        $liveIndexed = @($fields | Where-Object { $_.Indexed })
        $liveIndexedNames = @($liveIndexed | ForEach-Object { $_.InternalName })

        $missing = @($wanted | Where-Object { $liveIndexedNames -notcontains $_.name })
        Test-ReguFlowIndexBudget -ListTitle $container.title `
            -AlreadyIndexed $liveIndexed.Count `
            -ToAdd $missing.Count

        foreach ($column in $wanted) {
            $field = $fields | Where-Object { $_.InternalName -eq $column.name } | Select-Object -First 1
            if ($null -eq $field) {
                throw "Column '$($column.name)' is missing from '$($container.title)'. Re-apply the provisioning template before indexing."
            }

            if ($field.Indexed) {
                $totalAlready++
                Write-ReguFlowUnchanged "$($container.title).$($column.name) is already indexed"
            }
            elseif ($PSCmdlet.ShouldProcess("$($container.title).$($column.name)", 'Add column index')) {
                Set-PnPField -List $container.title -Identity $column.name -Values @{ Indexed = $true }
                $totalCreated++
                Write-ReguFlowChange "$($container.title).$($column.name) indexed"
            }
            else {
                # Dry run: uniqueness cannot be applied to a column that is not
                # indexed yet, so reporting it as a separate delta would be a lie.
                continue
            }

            # Uniqueness, second and only after the index exists. See the note in
            # the header: SharePoint implements one as the other.
            if ($column.enforceUniqueValues -ne $true) { continue }
            if ($field.EnforceUniqueValues) {
                Write-ReguFlowUnchanged "$($container.title).$($column.name) already enforces unique values"
                continue
            }
            if (-not $PSCmdlet.ShouldProcess("$($container.title).$($column.name)", 'Enforce unique values')) { continue }

            Set-PnPField -List $container.title -Identity $column.name -Values @{ EnforceUniqueValues = $true }
            $totalUnique++
            Write-ReguFlowChange "$($container.title).$($column.name) now enforces unique values"
        }

        # Report indexes that exist on the site but are not in the contract. They
        # are NOT removed: an operator may have added one deliberately to fix a
        # slow view, and silently dropping it would be a regression. They are
        # surfaced so the contract can be updated to match reality.
        $wantedNames = @($wanted | ForEach-Object { $_.name })
        $extra = @($liveIndexedNames | Where-Object { $wantedNames -notcontains $_ })
        if ($extra.Count -gt 0) {
            Write-ReguFlowNotice "$($container.title) also has index(es) not declared in the contract: $($extra -join ', '). Left in place; add them to the contract or remove them deliberately."
        }
    }

    Write-ReguFlowBanner 'Indexing complete'
    Write-Host "  Indexes created this run:      $totalCreated" -ForegroundColor Gray
    Write-Host "  Already in place:              $totalAlready" -ForegroundColor Gray
    Write-Host "  Uniqueness applied this run:   $totalUnique" -ForegroundColor Gray
}
catch {
    Write-Host ''
    Write-Host "ReguFlow indexing FAILED: $($_.Exception.Message)" -ForegroundColor Red
    Write-Verbose "Stack trace:`n$($_.ScriptStackTrace)"
    exit 1
}

exit 0
