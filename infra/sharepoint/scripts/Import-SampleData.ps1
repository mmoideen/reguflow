#Requires -Version 7.0
<#
    .SYNOPSIS
        Imports the ReguFlow seed data: the Document Registry, the Review
        Assignments that hang off it, and the flows' System State.

    .DESCRIPTION
        Reads arrays of objects whose property names are the contract's internal
        column names (Owner and Reviewer as UPN strings, dates as ISO-8601
        yyyy-MM-dd) and creates one list item per row.

        THREE PASSES, IN THIS ORDER
        ===========================
        1. data/seed/document-registry.seed.json  -> Document Registry
        2. data/seed/review-assignments.seed.json -> Review Assignments
        3. data/seed/system-state.seed.json       -> ReguFlow System State

        The second pass depends on the first: an assignment's RegistryDocumentID is
        a SharePoint LOOKUP, and a lookup is written as the target row's numeric
        item id, not as the business key. So the registry pass records the
        DocumentID -> item id mapping it creates (and the mapping already on the
        site), and the assignment pass resolves each seed row through it.

        Without pass 2 a fresh environment comes up with a full registry and an
        empty review queue: every reviewer's only screen is blank, and nothing
        about the review workflow can be demonstrated or tested.

        Pass 3 depends on neither, but it is last because its rows describe the
        state of a system the first two passes have just finished building.

        Behaviour:
          * If a seed file is absent that pass WARNS and is skipped. A missing
            sample-data file is not a deployment failure - production deployments
            are expected not to have one.
          * Rows whose DocumentID (pass 1) or AssignmentID (pass 2) already exists
            are skipped, so re-running never duplicates. Those are the idempotency
            keys; both are unique and indexed in the contract precisely so this
            check is cheap and safe. Pass 3 UPSERTS on StateKey instead of
            skipping, because a state row's whole purpose is its current value.
          * UPNs are resolved to site users once and cached, so a 500-row seed does
            not make 1000 people-picker round trips.
          * Every value is converted according to the column's contract type, and
            Choice values are validated against the contract's choice list, so a
            typo in the seed fails with a readable message instead of creating a
            row SharePoint will later reject.
          * A row that fails is reported and the import continues; the script exits
            non-zero at the end if anything failed, so CI still sees a red build.

        THE DELEGABLE EMAIL SHADOWS
        ===========================
        The contract carries OwnerEmailText and ReviewerEmailText on the registry:
        plain Text copies of the Person columns' addresses, because a SharePoint
        Person column is never delegable in Power Apps and a filter on it silently
        truncates. At run time the Audit Logger flow maintains them; at seed time
        there is no flow.

        A seed row that carries them explicitly wins. Where it does not, this
        script derives them from the same UPN it used to resolve the Person value,
        so a hand-written or older seed still lands with working shadows instead of
        rows that are invisible to the very queries those columns exist to make
        possible.

        THE HEARTBEAT ROW IS NOT SAMPLE DATA
        ====================================
        Every other seed row is data ABOUT documents. One row in
        system-state.seed.json is state about the SYSTEM: the key named by the
        contract's escalation.deadMansSwitch.heartbeatKey, which the Flow Health
        Monitor reads to decide whether the Daily Reminder has died.

        Importing that row verbatim would be actively harmful. Its UpdatedAt is
        frozen at the seed's 2026-08-28 reference date, so on any deployment more
        than staleAfterHours (72) past that - which is every deployment, almost
        immediately - the monitor's first run finds a heartbeat already days stale
        and fires the dead man's switch before the Daily Reminder has ever had the
        chance to write a real one. Its StateValue is worse: a fabricated run
        summary ("14 notified, 5 tier1 ...") describing a run that never happened,
        in a system whose entire argument is that its records are true.

        Skipping the row instead does not help. The monitor FAILS CLOSED - a
        heartbeat row that is missing is treated as stale, deliberately, because a
        monitor that cannot see the heartbeat is as blind as a flow that stopped
        writing it. An absent row produces the same day-one alert.

        So this pass imports the heartbeat row and rewrites its three non-key
        values into a true statement: UpdatedAt = now, StateValue = a provisioning
        marker, UpdatedBy = this script. That is a genuine "the system was stood up
        at T and no reminder run has happened yet" marker. It buys exactly
        staleAfterHours of grace, which covers the first scheduled reminder run
        comfortably - and if the Daily Reminder is never switched on, the marker
        ages out and the switch fires correctly three days later instead of never.
        The substitution is reported on every run, never done quietly.

        The other seeded key, ModuleCompletionPosted|<module>, is imported verbatim
        and that is deliberate: it asserts that the celebration for an already
        complete module was posted before the system existed, which is exactly what
        stops ModuleCompletion announcing it on the next unrelated edit. The module
        it names never celebrates. That is the intent, and it is documented in
        infra/sharepoint/README.md so it does not read as a missing feature.

        WHY -WhatIf REALLY MEANS -WhatIf
        ================================
        Resolving a UPN to a site user is New-PnPUser, which performs an EnsureUser
        - a WRITE that adds the account to the site's User Information List. Doing
        that during value conversion meant a dry run quietly stamped every seed UPN
        into the tenant. Under -WhatIf the resolution is skipped entirely and a
        sentinel id is carried through the conversion; nothing is written, because
        the row creation is behind ShouldProcess anyway.

        DATE HANDLING
        =============
        SharePoint stores date/time in UTC and renders it in the site's regional
        time zone. A DateOnly value written as midnight UTC renders as the PREVIOUS
        day for every time zone west of Greenwich (America/New_York, the contract's
        escalation timezone, is UTC-4/-5). Date-only values are therefore written at
        12:00 UTC, which renders as the intended calendar date in every time zone
        from UTC-11 to UTC+11.

    .PARAMETER SiteUrl
        Absolute URL of the target SharePoint site.

    .PARAMETER SeedPath
        Path to the Document Registry seed JSON. Defaults to
        data/seed/document-registry.seed.json relative to the repository root.

    .PARAMETER ReviewAssignmentsSeedPath
        Path to the Review Assignments seed JSON. Defaults to
        data/seed/review-assignments.seed.json relative to the repository root.

    .PARAMETER SystemStateSeedPath
        Path to the System State seed JSON. Defaults to
        data/seed/system-state.seed.json relative to the repository root.

    .PARAMETER SkipReviewAssignments
        Do not import the review assignments. The reverse is not offered:
        assignments without the registry rows they point at cannot be written.

    .PARAMETER SkipSystemState
        Do not import the System State rows. Worth passing when re-running the
        seed against an environment whose flows are already live: the import is an
        upsert, so it would otherwise re-assert the seeded ModuleCompletionPosted
        markers and overwrite a real heartbeat with a provisioning one.

    .PARAMETER WhatIf
        Provided by [CmdletBinding(SupportsShouldProcess)]; not redeclared, because
        a second [switch]$WhatIf would collide with the common parameter.

    .EXAMPLE
        ./Import-SampleData.ps1 -SiteUrl https://contoso.sharepoint.com/sites/RegulatoryAffairs -WhatIf
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)]
    [ValidateNotNullOrEmpty()]
    [string]$SiteUrl,

    [string]$TenantId,

    [string]$ClientId,

    [string]$SeedPath = (Join-Path -Path $PSScriptRoot -ChildPath '../../../data/seed/document-registry.seed.json'),

    [string]$ReviewAssignmentsSeedPath = (Join-Path -Path $PSScriptRoot -ChildPath '../../../data/seed/review-assignments.seed.json'),

    [string]$SystemStateSeedPath = (Join-Path -Path $PSScriptRoot -ChildPath '../../../data/seed/system-state.seed.json'),

    [switch]$SkipReviewAssignments,

    [switch]$SkipSystemState,

    [string]$ContractPath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0

Import-Module -Name (Join-Path -Path $PSScriptRoot -ChildPath 'ReguFlow.Common.psm1') -Force -ErrorAction Stop

# Carried through value conversion during a dry run in place of a real site user
# id. It is never written: row creation sits behind ShouldProcess, which is false
# for the same run. Negative so that a future code path which did try to write it
# fails loudly rather than binding to user 0.
$script:DryRunUserId = -1

function Resolve-ReguFlowUserId {
    <#
        .SYNOPSIS
            Resolves a UPN to a site user id, caching both hits and misses.
        .DESCRIPTION
            New-PnPUser performs an EnsureUser, which WRITES the account into the
            site's User Information List. That is a tenant-visible side effect, so
            under -WhatIf it is not called at all - the same discipline
            Set-ReguFlowPermissions.ps1 applies to its people-picker fallback and
            its service-account grant.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Upn,
        [Parameter(Mandatory)][hashtable]$Cache
    )

    if ($WhatIfPreference) {
        return $script:DryRunUserId
    }

    if ($Cache.ContainsKey($Upn)) {
        if ($null -eq $Cache[$Upn]) {
            throw "User '$Upn' could not be resolved on this site (cached failure)."
        }
        return $Cache[$Upn]
    }

    try {
        $user = New-PnPUser -LoginName $Upn -ErrorAction Stop
        $Cache[$Upn] = $user.Id
        return $user.Id
    }
    catch {
        $Cache[$Upn] = $null
        throw "User '$Upn' could not be resolved on this site: $($_.Exception.Message)"
    }
}

function ConvertTo-ReguFlowDateValue {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$RawValue,
        [Parameter(Mandatory)][string]$DisplayFormat
    )

    $parsed = [datetime]::MinValue
    $styles = [System.Globalization.DateTimeStyles]::RoundtripKind
    $invariant = [cultureinfo]::InvariantCulture

    if (-not [datetime]::TryParseExact($RawValue, 'yyyy-MM-dd', $invariant, [System.Globalization.DateTimeStyles]::None, [ref]$parsed)) {
        if (-not [datetime]::TryParse($RawValue, $invariant, $styles, [ref]$parsed)) {
            throw "'$RawValue' is not a valid ISO-8601 date. Expected yyyy-MM-dd (or a full ISO-8601 timestamp for DateTime columns)."
        }
    }

    if ($DisplayFormat -eq 'DateOnly') {
        # Noon UTC: see the DATE HANDLING note in the header.
        return [datetime]::SpecifyKind($parsed.Date.AddHours(12), [System.DateTimeKind]::Utc)
    }

    if ($parsed.Kind -eq [System.DateTimeKind]::Unspecified) {
        return [datetime]::SpecifyKind($parsed, [System.DateTimeKind]::Utc)
    }
    return $parsed.ToUniversalTime()
}

function ConvertTo-ReguFlowFieldValue {
    <#
        .SYNOPSIS
            Converts one seed value using the column's contract definition.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][hashtable]$Column,
        [Parameter(Mandatory)][AllowNull()]$RawValue,
        [Parameter(Mandatory)][hashtable]$UserCache,
        [hashtable]$LookupMap = @{}
    )

    switch ($Column.type) {
        'Text' {
            $text = [string]$RawValue
            if ($Column.ContainsKey('maxLength') -and $text.Length -gt [int]$Column.maxLength) {
                throw "Value for '$($Column.name)' is $($text.Length) characters, over the column limit of $($Column.maxLength)."
            }
            return $text
        }
        'Note' { return [string]$RawValue }
        'Number' {
            $number = 0.0
            if (-not [double]::TryParse([string]$RawValue, [System.Globalization.NumberStyles]::Any, [cultureinfo]::InvariantCulture, [ref]$number)) {
                throw "Value '$RawValue' for '$($Column.name)' is not numeric."
            }
            if ($Column.ContainsKey('minimum') -and $number -lt [double]$Column.minimum) {
                throw "Value $number for '$($Column.name)' is below the contract minimum of $($Column.minimum)."
            }
            if ($Column.ContainsKey('maximum') -and $number -gt [double]$Column.maximum) {
                throw "Value $number for '$($Column.name)' is above the contract maximum of $($Column.maximum)."
            }
            return $number
        }
        'Choice' {
            $choice = [string]$RawValue
            if (@($Column.choices) -notcontains $choice) {
                throw "Value '$choice' is not a valid choice for '$($Column.name)'. Allowed: $(@($Column.choices) -join ', ')."
            }
            return $choice
        }
        'DateTime' {
            $format = 'DateOnly'
            if ($Column.ContainsKey('displayFormat')) { $format = [string]$Column.displayFormat }
            return (ConvertTo-ReguFlowDateValue -RawValue ([string]$RawValue) -DisplayFormat $format)
        }
        'User' {
            return (Resolve-ReguFlowUserId -Upn ([string]$RawValue) -Cache $UserCache)
        }
        'URL' {
            # PnP accepts "<url>, <description>" for a hyperlink field. Seed values
            # are plain URLs; the description is filled in by the caller.
            return [string]$RawValue
        }
        'Lookup' {
            # A lookup is stored as the TARGET ROW'S ITEM ID. The seed carries the
            # business key (REG-2026-0001), so it has to be translated through the
            # map the registry pass built.
            $key = [string]$RawValue
            if (-not $LookupMap.ContainsKey($key)) {
                throw "Lookup '$($Column.name)' points at '$key', which does not exist in '$($Column.lookupList)'. Import the registry seed first, or fix the seed reference."
            }
            return $LookupMap[$key]
        }
        default {
            throw "Column '$($Column.name)' has contract type '$($Column.type)', which Import-SampleData does not know how to write. Extend ConvertTo-ReguFlowFieldValue deliberately rather than guessing."
        }
    }
}

function Get-ReguFlowSeedRow {
    <#
        .SYNOPSIS
            Loads a seed file, or returns $null when it is absent (not an error).
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Label
    )

    if (-not (Test-Path -LiteralPath $Path)) {
        Write-Warning "$Label seed file not found at '$Path'. Nothing to import from it; this is not an error."
        return $null
    }
    $resolved = (Resolve-Path -LiteralPath $Path).Path
    $rows = @(Get-Content -LiteralPath $resolved -Raw | ConvertFrom-Json -AsHashtable)
    Write-ReguFlowUnchanged "$($rows.Count) row(s) in $resolved"
    return $rows
}

function Get-ReguFlowContractList {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][hashtable]$Contract,
        [Parameter(Mandatory)][string]$Key
    )

    $list = @($Contract.lists | Where-Object { $_.key -eq $Key }) | Select-Object -First 1
    if ($null -eq $list) { throw "The contract has no list with key '$Key'." }
    return $list
}

function Get-ReguFlowHeartbeatKey {
    <#
        .SYNOPSIS
            Returns contract escalation.deadMansSwitch.heartbeatKey, or $null.
        .DESCRIPTION
            Read from the contract rather than pasted in, so renaming the key in
            one place cannot leave the importer quietly special-casing a key that
            no longer exists. Returns $null when the contract declares no dead
            man's switch, in which case no row gets special treatment.
    #>
    [CmdletBinding()]
    param([Parameter(Mandatory)][hashtable]$Contract)

    if (-not $Contract.ContainsKey('escalation')) { return $null }
    $escalation = $Contract.escalation
    if ($null -eq $escalation -or -not $escalation.ContainsKey('deadMansSwitch')) { return $null }
    $switch = $escalation.deadMansSwitch
    if ($null -eq $switch -or -not $switch.ContainsKey('heartbeatKey')) { return $null }

    $key = [string]$switch.heartbeatKey
    if ([string]::IsNullOrWhiteSpace($key)) { return $null }
    return $key
}

try {
    Write-ReguFlowBanner 'ReguFlow sample data - prerequisites'

    $registrySeedPresent = Test-Path -LiteralPath $SeedPath
    $assignmentSeedPresent = (-not $SkipReviewAssignments) -and (Test-Path -LiteralPath $ReviewAssignmentsSeedPath)
    $stateSeedPresent = (-not $SkipSystemState) -and (Test-Path -LiteralPath $SystemStateSeedPath)
    if (-not $registrySeedPresent -and -not $assignmentSeedPresent -and -not $stateSeedPresent) {
        Write-Warning "No seed file found at '$SeedPath', '$ReviewAssignmentsSeedPath' or '$SystemStateSeedPath'. Nothing to import; this is not an error."
        exit 0
    }

    Confirm-ReguFlowPrerequisites
    $contract = Get-ReguFlowContract -ContractPath $ContractPath
    Connect-ReguFlowSite -SiteUrl $SiteUrl -TenantId $TenantId -ClientId $ClientId

    $registry = Get-ReguFlowContractList -Contract $contract -Key 'DocumentRegistry'
    $registryTitle = $registry.title

    if (-not (Test-ReguFlowContainerReady -Title $registryTitle -IsDryRun:$WhatIfPreference)) {
        exit 0
    }

    $registryColumns = @{}
    foreach ($column in $registry.columns) { $registryColumns[$column.name] = $column }

    $userCache = @{}
    $failures = [System.Collections.Generic.List[string]]::new()

    # ==================================================================
    # PASS 1 - Document Registry.
    # ==================================================================
    Write-ReguFlowBanner 'Reading Document Registry seed'
    $registrySeed = @()
    if ($registrySeedPresent) { $registrySeed = @(Get-ReguFlowSeedRow -Path $SeedPath -Label 'Document Registry') }

    $documentIdRegex = $null
    $assignmentIdRegex = $null
    if ($contract.ContainsKey('namingConventions')) {
        if ($contract.namingConventions.ContainsKey('documentIdRegex')) { $documentIdRegex = [string]$contract.namingConventions.documentIdRegex }
        if ($contract.namingConventions.ContainsKey('assignmentIdRegex')) { $assignmentIdRegex = [string]$contract.namingConventions.assignmentIdRegex }
    }

    # DocumentID -> SharePoint item id. Doubles as the "already imported" set for
    # pass 1 and as the lookup resolver for pass 2. Fetched once; PageSize keeps
    # the request under the view threshold even past 5000 rows.
    Write-ReguFlowStep 'Reading existing DocumentIDs'
    $registryItemIds = @{}
    foreach ($item in (Get-PnPListItem -List $registryTitle -Fields 'DocumentID' -PageSize 500)) {
        $value = $item['DocumentID']
        if ($null -ne $value) { $registryItemIds[[string]$value] = $item.Id }
    }
    Write-ReguFlowUnchanged "$($registryItemIds.Count) document(s) already in '$registryTitle'"

    $registryCreated = 0
    $registrySkipped = 0
    $rowNumber = 0

    foreach ($row in $registrySeed) {
        $rowNumber++
        try {
            if (-not $row.ContainsKey('DocumentID') -or [string]::IsNullOrWhiteSpace([string]$row['DocumentID'])) {
                throw 'Row has no DocumentID.'
            }
            $documentId = [string]$row['DocumentID']

            if ($null -ne $documentIdRegex -and $documentId -notmatch $documentIdRegex) {
                throw "DocumentID '$documentId' does not match the contract format $($contract.namingConventions.documentIdFormat)."
            }

            if ($registryItemIds.ContainsKey($documentId)) {
                $registrySkipped++
                Write-ReguFlowUnchanged "$documentId already exists; skipped"
                continue
            }

            $values = @{}
            foreach ($property in $row.Keys) {
                if (-not $registryColumns.ContainsKey($property)) {
                    Write-ReguFlowNotice "Row $rowNumber ($documentId): seed property '$property' is not a Document Registry column in the contract; ignored."
                    continue
                }
                $raw = $row[$property]
                if ($null -eq $raw -or ($raw -is [string] -and [string]::IsNullOrWhiteSpace($raw))) { continue }
                $values[$property] = ConvertTo-ReguFlowFieldValue -Column $registryColumns[$property] -RawValue $raw -UserCache $userCache
            }

            # The delegable shadows of Owner and Reviewer. The flow maintains them
            # at run time; at seed time nothing does, and a registry whose
            # OwnerEmailText is empty is a registry whose "my documents" filter -
            # the only delegable one there is - returns nothing. A seed that
            # supplies them explicitly wins; this is the fallback.
            foreach ($shadow in @(
                    @{ Person = 'Owner'; Text = 'OwnerEmailText' },
                    @{ Person = 'Reviewer'; Text = 'ReviewerEmailText' }
                )) {
                if (-not $registryColumns.ContainsKey($shadow.Text)) { continue }
                if ($values.ContainsKey($shadow.Text)) { continue }
                if (-not $row.ContainsKey($shadow.Person)) { continue }
                $upn = [string]$row[$shadow.Person]
                if ([string]::IsNullOrWhiteSpace($upn)) { continue }
                $values[$shadow.Text] = ConvertTo-ReguFlowFieldValue -Column $registryColumns[$shadow.Text] -RawValue $upn -UserCache $userCache
            }

            foreach ($column in $registry.columns) {
                if ($column.required -and -not $values.ContainsKey($column.name)) {
                    throw "Required column '$($column.name)' is missing or empty."
                }
            }

            # The contract notes that DocumentName "maps to Title internally":
            # mirror it so search, breadcrumbs and the item link text are useful.
            if ($values.ContainsKey('DocumentName')) {
                $values['Title'] = $values['DocumentName']
            }

            # PnP writes a hyperlink field from "<url>, <description>". The
            # DocumentID is used as the description rather than DocumentName
            # because document titles routinely contain commas ("... New Drug,
            # Biologic, or Antibiotic") and a comma is the delimiter itself.
            if ($values.ContainsKey('SharePointDocumentLink')) {
                $values['SharePointDocumentLink'] = "$($values['SharePointDocumentLink']), $documentId"
            }

            if (-not $PSCmdlet.ShouldProcess("$registryTitle / $documentId", 'Create list item')) { continue }

            $created = Add-PnPListItem -List $registryTitle -Values $values
            $registryItemIds[$documentId] = $created.Id
            $registryCreated++
            Write-ReguFlowChange "Created $documentId"
        }
        catch {
            $failures.Add("Document Registry row $rowNumber : $($_.Exception.Message)")
            Write-Warning "Document Registry row $rowNumber failed: $($_.Exception.Message)"
        }
    }

    # ==================================================================
    # PASS 2 - Review Assignments.
    # ==================================================================
    $assignmentCreated = 0
    $assignmentSkipped = 0
    $assignmentSeed = @()
    $assignmentTitle = $null

    if ($SkipReviewAssignments) {
        Write-ReguFlowBanner 'Review Assignments'
        Write-ReguFlowUnchanged 'Skipped: -SkipReviewAssignments was supplied.'
    }
    else {
        $assignments = Get-ReguFlowContractList -Contract $contract -Key 'ReviewAssignments'
        $assignmentTitle = $assignments.title

        if (-not (Test-ReguFlowContainerReady -Title $assignmentTitle -IsDryRun:$WhatIfPreference)) {
            Write-ReguFlowNotice "'$assignmentTitle' is not provisioned yet; the review queue is not seeded."
        }
        else {
            Write-ReguFlowBanner 'Reading Review Assignments seed'
            $loaded = Get-ReguFlowSeedRow -Path $ReviewAssignmentsSeedPath -Label 'Review Assignments'
            if ($null -ne $loaded) { $assignmentSeed = @($loaded) }

            $assignmentColumns = @{}
            foreach ($column in $assignments.columns) { $assignmentColumns[$column.name] = $column }

            Write-ReguFlowStep 'Reading existing AssignmentIDs'
            $existingAssignmentIds = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
            foreach ($item in (Get-PnPListItem -List $assignmentTitle -Fields 'AssignmentID' -PageSize 500)) {
                $value = $item['AssignmentID']
                if ($null -ne $value) { [void]$existingAssignmentIds.Add([string]$value) }
            }
            Write-ReguFlowUnchanged "$($existingAssignmentIds.Count) assignment(s) already in '$assignmentTitle'"

            $rowNumber = 0
            foreach ($row in $assignmentSeed) {
                $rowNumber++
                try {
                    if (-not $row.ContainsKey('AssignmentID') -or [string]::IsNullOrWhiteSpace([string]$row['AssignmentID'])) {
                        throw 'Row has no AssignmentID.'
                    }
                    $assignmentId = [string]$row['AssignmentID']

                    if ($null -ne $assignmentIdRegex -and $assignmentId -notmatch $assignmentIdRegex) {
                        throw "AssignmentID '$assignmentId' does not match the contract format $($contract.namingConventions.assignmentIdFormat)."
                    }

                    if ($existingAssignmentIds.Contains($assignmentId)) {
                        $assignmentSkipped++
                        Write-ReguFlowUnchanged "$assignmentId already exists; skipped"
                        continue
                    }

                    # Under -WhatIf the registry rows this assignment points at were
                    # never created, so the lookup genuinely cannot resolve. That is
                    # a property of the dry run, not a defect in the seed.
                    $targetDocumentId = [string]$row['RegistryDocumentID']
                    if ($WhatIfPreference -and -not $registryItemIds.ContainsKey($targetDocumentId)) {
                        Write-ReguFlowNotice "$assignmentId -> $targetDocumentId : would be created once the registry pass has actually run (dry run)."
                        continue
                    }

                    $values = @{}
                    foreach ($property in $row.Keys) {
                        if (-not $assignmentColumns.ContainsKey($property)) {
                            Write-ReguFlowNotice "Row $rowNumber ($assignmentId): seed property '$property' is not a Review Assignments column in the contract; ignored."
                            continue
                        }
                        $raw = $row[$property]
                        if ($null -eq $raw -or ($raw -is [string] -and [string]::IsNullOrWhiteSpace($raw))) { continue }
                        $values[$property] = ConvertTo-ReguFlowFieldValue -Column $assignmentColumns[$property] `
                            -RawValue $raw `
                            -UserCache $userCache `
                            -LookupMap $registryItemIds
                    }

                    foreach ($column in $assignments.columns) {
                        if ($column.required -and -not $values.ContainsKey($column.name)) {
                            throw "Required column '$($column.name)' is missing or empty."
                        }
                    }

                    # Title is optional on this list too; mirror the AssignmentID so
                    # the item link and search results say what the row is.
                    $values['Title'] = $assignmentId

                    if (-not $PSCmdlet.ShouldProcess("$assignmentTitle / $assignmentId", 'Create list item')) { continue }

                    Add-PnPListItem -List $assignmentTitle -Values $values | Out-Null
                    [void]$existingAssignmentIds.Add($assignmentId)
                    $assignmentCreated++
                    Write-ReguFlowChange "Created $assignmentId -> $targetDocumentId"
                }
                catch {
                    $failures.Add("Review Assignments row $rowNumber : $($_.Exception.Message)")
                    Write-Warning "Review Assignments row $rowNumber failed: $($_.Exception.Message)"
                }
            }
        }
    }

    # ==================================================================
    # PASS 3 - ReguFlow System State.
    #
    # An UPSERT, not a create-or-skip. StateKey carries EnforceUniqueValues, so a
    # blind create against an existing key is a 400 from the unique index rather
    # than a no-op - and unlike a document, a state row's whole purpose is its
    # CURRENT value, so leaving a stale one in place would be the wrong kind of
    # idempotency.
    # ==================================================================
    $stateCreated = 0
    $stateUpdated = 0
    $stateSeed = @()
    $stateTitle = $null

    if ($SkipSystemState) {
        Write-ReguFlowBanner 'ReguFlow System State'
        Write-ReguFlowUnchanged 'Skipped: -SkipSystemState was supplied.'
    }
    else {
        $systemState = Get-ReguFlowContractList -Contract $contract -Key 'SystemState'
        $stateTitle = $systemState.title

        if (-not (Test-ReguFlowContainerReady -Title $stateTitle -IsDryRun:$WhatIfPreference)) {
            Write-ReguFlowNotice "'$stateTitle' is not provisioned yet; the flows' state rows are not seeded."
        }
        else {
            Write-ReguFlowBanner 'Reading System State seed'
            $loadedState = Get-ReguFlowSeedRow -Path $SystemStateSeedPath -Label 'System State'
            if ($null -ne $loadedState) { $stateSeed = @($loadedState) }

            $stateColumns = @{}
            foreach ($column in $systemState.columns) { $stateColumns[$column.name] = $column }

            $heartbeatKey = Get-ReguFlowHeartbeatKey -Contract $contract
            if ($null -eq $heartbeatKey) {
                Write-ReguFlowNotice 'The contract declares no escalation.deadMansSwitch.heartbeatKey, so no seed row is treated as a heartbeat. Every row is imported verbatim.'
            }

            Write-ReguFlowStep 'Reading existing StateKeys'
            $existingStateItems = @{}
            foreach ($item in (Get-PnPListItem -List $stateTitle -Fields 'StateKey' -PageSize 500)) {
                $value = $item['StateKey']
                if ($null -ne $value) { $existingStateItems[[string]$value] = $item.Id }
            }
            Write-ReguFlowUnchanged "$($existingStateItems.Count) state row(s) already in '$stateTitle'"

            $rowNumber = 0
            foreach ($row in $stateSeed) {
                $rowNumber++
                try {
                    if (-not $row.ContainsKey('StateKey') -or [string]::IsNullOrWhiteSpace([string]$row['StateKey'])) {
                        throw 'Row has no StateKey.'
                    }
                    $stateKey = [string]$row['StateKey']

                    $values = @{}
                    foreach ($property in $row.Keys) {
                        if (-not $stateColumns.ContainsKey($property)) {
                            Write-ReguFlowNotice "Row $rowNumber ($stateKey): seed property '$property' is not a System State column in the contract; ignored."
                            continue
                        }
                        $raw = $row[$property]
                        if ($null -eq $raw -or ($raw -is [string] -and [string]::IsNullOrWhiteSpace($raw))) { continue }
                        # UpdatedBy is Text, not Person - the writer is always the
                        # service account, so the useful value is the flow name.
                        # Nothing here ever reaches the user resolver.
                        $values[$property] = ConvertTo-ReguFlowFieldValue -Column $stateColumns[$property] -RawValue $raw -UserCache $userCache
                    }

                    # The heartbeat. See THE HEARTBEAT ROW IS NOT SAMPLE DATA above:
                    # the seed's frozen timestamp is stale by construction, and
                    # importing it verbatim trips the dead man's switch on day one.
                    if ($null -ne $heartbeatKey -and $stateKey -ieq $heartbeatKey) {
                        $stampedAt = [datetime]::UtcNow
                        if ($stateColumns.ContainsKey('UpdatedAt')) {
                            $values['UpdatedAt'] = $stampedAt
                        }
                        if ($stateColumns.ContainsKey('StateValue')) {
                            $values['StateValue'] = 'Provisioned|Import-SampleData|no DailyReminder run yet'
                        }
                        if ($stateColumns.ContainsKey('UpdatedBy')) {
                            $values['UpdatedBy'] = 'Import-SampleData'
                        }
                        Write-ReguFlowNotice "$stateKey : seeded values REPLACED. UpdatedAt stamped $($stampedAt.ToString('yyyy-MM-ddTHH:mm:ssZ')) instead of the seed's frozen reference date, and the fabricated run summary replaced with a provisioning marker. The seeded timestamp goes stale a few days after the seed was written, after which importing it verbatim would trip the dead man's switch before the Daily Reminder had ever run - and an absent row would too, because the monitor fails closed. This marker is true, and it expires on schedule if the Daily Reminder is never switched on."
                    }

                    foreach ($column in $systemState.columns) {
                        if ($column.required -and -not $values.ContainsKey($column.name)) {
                            throw "Required column '$($column.name)' is missing or empty."
                        }
                    }

                    # Title is optional on this list; mirror the key so the item
                    # link and search results say which marker the row is.
                    $values['Title'] = $stateKey

                    if ($existingStateItems.ContainsKey($stateKey)) {
                        if (-not $PSCmdlet.ShouldProcess("$stateTitle / $stateKey", 'Update list item')) { continue }
                        Set-PnPListItem -List $stateTitle -Identity $existingStateItems[$stateKey] -Values $values | Out-Null
                        $stateUpdated++
                        Write-ReguFlowChange "Updated $stateKey"
                    }
                    else {
                        if (-not $PSCmdlet.ShouldProcess("$stateTitle / $stateKey", 'Create list item')) { continue }
                        $createdState = Add-PnPListItem -List $stateTitle -Values $values
                        $existingStateItems[$stateKey] = $createdState.Id
                        $stateCreated++
                        Write-ReguFlowChange "Created $stateKey"
                    }
                }
                catch {
                    $failures.Add("System State row $rowNumber : $($_.Exception.Message)")
                    Write-Warning "System State row $rowNumber failed: $($_.Exception.Message)"
                }
            }
        }
    }

    Write-ReguFlowBanner 'Sample data summary'
    Write-Host ("  {0,-22} {1,6} seed  {2,6} created  {3,6} skipped" -f $registryTitle, $registrySeed.Count, $registryCreated, $registrySkipped) -ForegroundColor Gray
    if ($null -ne $assignmentTitle) {
        Write-Host ("  {0,-22} {1,6} seed  {2,6} created  {3,6} skipped" -f $assignmentTitle, $assignmentSeed.Count, $assignmentCreated, $assignmentSkipped) -ForegroundColor Gray
    }
    if ($null -ne $stateTitle) {
        Write-Host ("  {0,-22} {1,6} seed  {2,6} created  {3,6} updated" -f $stateTitle, $stateSeed.Count, $stateCreated, $stateUpdated) -ForegroundColor Gray
    }
    Write-Host "  Failed:                $($failures.Count)" -ForegroundColor Gray

    if ($failures.Count -gt 0) {
        throw "$($failures.Count) seed row(s) failed:`n  $($failures -join "`n  ")"
    }
}
catch {
    Write-Host ''
    Write-Host "ReguFlow sample data import FAILED: $($_.Exception.Message)" -ForegroundColor Red
    Write-Verbose "Stack trace:`n$($_.ScriptStackTrace)"
    exit 1
}

exit 0
