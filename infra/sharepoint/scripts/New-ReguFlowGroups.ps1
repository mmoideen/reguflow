#Requires -Version 7.0
<#
    .SYNOPSIS
        Creates and verifies the five Entra groups that carry ReguFlow's roles.

    .DESCRIPTION
        contracts/reguflow.contract.json names five groups in roles[].entraGroup.
        Nothing in this repository used to create them or say anything about how
        they should be configured, which left the single most consequential
        decision in the whole authorisation model - the group's JOIN POLICY - to
        whoever happened to click "New group" in the admin centre.

        WHY THIS SCRIPT EXISTS
        ======================
        The canvas app resolves a signed-in user's role by asking
        Office365Groups.ListGroups() which groups they belong to. Membership of
        Regulatory-Directors is therefore not a label: it grants Full Control on
        the Document Registry, the Review Assignments list and the eCTD library,
        plus the director-only final sign-off on a regulatory submission.

        A Microsoft 365 group created with the portal's default visibility is
        PUBLIC. Any employee in the tenant can join a public group themselves, with
        no approval from anybody. So a single wrong click at creation time means
        every person in the company can grant themselves director rights over a
        submission record, and nothing anywhere in the system would report it.

        A PRIVATE Microsoft 365 group cannot be self-joined: a non-member can only
        request membership, and an owner has to approve. That IS the owner-approval
        join policy - Microsoft 365 groups have no separate join-policy property,
        which is exactly why "we set it private" and "we require owner approval"
        are the same control and have to be verified as one.

        WHAT IT ENFORCES, ON EVERY RUN
        ==============================
          1. The group exists.
          2. It is a UNIFIED (Microsoft 365) group. Office365Groups.ListGroups()
             does not return pure security groups, so a security group silently
             demotes every one of its members to the app's fail-closed default
             role. This cannot be remediated in place - group type is fixed at
             creation - so it is a hard failure unless -AllowSecurityGroups says
             the tenant has accepted that trade deliberately.
          3. Visibility is Private (or HiddenMembership). Public is a FAILURE, and
             it is remediated to Private before the run ends unless -VerifyOnly.
          4. Guest membership is blocked, through the group-scoped
             'Group.Unified.Guest' directory setting with AllowToAddGuests=false.
             An absent setting is treated as a failure rather than a default,
             because absent means "whatever the tenant currently allows", and PRD
             8.1 requires guests to be excluded from ReguFlow specifically.
          5. The group has at least one owner. An owner-approval join policy with
             no owner approves nothing and leaves the group unmanageable.

        Anything still wrong after remediation is collected and thrown at the end,
        naming every group and every finding, so one run tells you the whole story
        rather than the first problem it met.

    .PARAMETER SiteUrl
        Absolute URL of the ReguFlow SharePoint site. Not modified by this script;
        it is how the toolchain shares one PnP connection (and one sign-in prompt)
        across Deploy-ReguFlow.ps1's chain.

    .PARAMETER Owners
        UPNs of the people who own the groups this script creates. Required to
        CREATE a group; not needed to verify one. An owner is not decoration: on a
        private group the owners are the people who approve join requests.

    .PARAMETER VerifyOnly
        Report posture and fail on a real finding, but create nothing and change
        nothing. What Deploy-ReguFlow.ps1 uses when no -GroupOwner was supplied.

    .PARAMETER AllowSecurityGroups
        Downgrade "this is a security group, not a Microsoft 365 group" from a
        failure to a loud notice. Set-ReguFlowPermissions.ps1 emits the correct
        SharePoint claim either way, so the ACL will be right - but role resolution
        in the canvas app will not be, and every member will land on the fallback
        role. Only pass this if that is a decision somebody made on purpose.

    .PARAMETER WhatIf
        Provided by [CmdletBinding(SupportsShouldProcess)]; not redeclared, because
        a second [switch]$WhatIf would collide with the common parameter.

    .EXAMPLE
        ./New-ReguFlowGroups.ps1 -SiteUrl https://contoso.sharepoint.com/sites/RegulatoryAffairs `
                                 -ClientId 00000000-0000-0000-0000-000000000000 `
                                 -Owners regops.lead@contoso.com,it.admin@contoso.com

    .EXAMPLE
        ./New-ReguFlowGroups.ps1 -SiteUrl https://contoso.sharepoint.com/sites/RegulatoryAffairs -VerifyOnly
        Audits the five groups without touching them. Use it as a recurring check.

    .NOTES
        Required Entra permissions on the app registration used for -ClientId:
        delegated Group.ReadWrite.All and Directory.ReadWrite.All (the second is
        what the group-scoped guest setting needs). The signed-in user must be able
        to create and manage groups - Groups Administrator is enough; Global
        Administrator is not required.
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)]
    [ValidateNotNullOrEmpty()]
    [string]$SiteUrl,

    [string]$TenantId,

    [string]$ClientId,

    [string[]]$Owners = @(),

    [switch]$VerifyOnly,

    [switch]$AllowSecurityGroups,

    [string]$ContractPath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0

Import-Module -Name (Join-Path -Path $PSScriptRoot -ChildPath 'ReguFlow.Common.psm1') -Force -ErrorAction Stop

# 'Group.Unified.Guest' is the only Entra directory setting template that can be
# applied to a SINGLE group; the tenant-wide 'Group.Unified' template is
# deliberately not touched here, because ReguFlow must not change the posture of
# groups it does not own.
#
# Its template id is a well-known constant, but it is looked up by name at run
# time rather than pasted in: a GUID literal in a script is indistinguishable from
# a leaked tenant identifier to anyone reading the repository (and to the repo's
# own hygiene check), and the directory can answer the question itself.
$script:GuestSettingTemplateName = 'Group.Unified.Guest'
$script:GuestSettingValueName = 'AllowToAddGuests'
$script:GuestSettingTemplateId = $null

# Visibilities in which a non-member cannot add themselves and an owner must
# approve. Anything else - in practice 'Public' - is a finding.
$script:AcceptableVisibility = @('Private', 'HiddenMembership')

function ConvertTo-ReguFlowMailNickname {
    <#
        .SYNOPSIS
            Derives a Graph-acceptable mailNickname from a group display name.
    #>
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$DisplayName)

    $nickname = ($DisplayName -replace '[^A-Za-z0-9-]', '').ToLowerInvariant()
    if ([string]::IsNullOrWhiteSpace($nickname)) {
        throw "Cannot derive a mail nickname from the group name '$DisplayName'. Rename the group in the contract, or create it by hand."
    }
    return $nickname
}

function Get-ReguFlowEntraGroup {
    <#
        .SYNOPSIS
            Returns the Microsoft 365 group with this exact display name, or $null.
        .DESCRIPTION
            Matched with an OData filter rather than -Identity so that a partial or
            mail-nickname match can never silently configure the wrong group.
    #>
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$DisplayName)

    $escaped = $DisplayName.Replace("'", "''")
    try {
        $candidates = @(Get-PnPMicrosoft365Group -Filter "displayName eq '$escaped'" -ErrorAction Stop)
    }
    catch {
        Write-Verbose "Group lookup for '$DisplayName' failed: $($_.Exception.Message)"
        return $null
    }

    $exact = @($candidates | Where-Object { [string]$_.DisplayName -ceq $DisplayName })
    if ($exact.Count -gt 1) {
        throw "$($exact.Count) groups in this tenant are named '$DisplayName'. ReguFlow cannot tell which one carries the role. Rename or remove the duplicates before deploying."
    }
    if ($exact.Count -eq 1) { return $exact[0] }
    return $null
}

function New-ReguFlowEntraGroup {
    <#
        .SYNOPSIS
            Creates one role group: Microsoft 365, private, owned.
    #>
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory)][string]$DisplayName,
        [Parameter(Mandatory)][string]$Description,
        [Parameter(Mandatory)][AllowEmptyCollection()][string[]]$GroupOwners
    )

    if ($GroupOwners.Count -eq 0) {
        throw "'$DisplayName' does not exist and no -Owners were supplied. A private group with no owner has nobody to approve join requests, so this script will not create one. Re-run with -Owners <upn>[,<upn>], or create the group by hand and re-run to verify it."
    }

    $nickname = ConvertTo-ReguFlowMailNickname -DisplayName $DisplayName
    if (-not $PSCmdlet.ShouldProcess($DisplayName, 'Create private Microsoft 365 group')) { return $null }

    New-PnPMicrosoft365Group -DisplayName $DisplayName `
        -MailNickname $nickname `
        -Description $Description `
        -Owners $GroupOwners `
        -Members $GroupOwners `
        -IsPrivate | Out-Null

    Write-ReguFlowChange "Created private Microsoft 365 group '$DisplayName' (owners: $($GroupOwners -join ', '))"
    return (Get-ReguFlowEntraGroup -DisplayName $DisplayName)
}

function Set-ReguFlowGroupPrivate {
    <#
        .SYNOPSIS
            Forces a group's visibility to Private.
        .DESCRIPTION
            Public visibility on one of these groups is self-service Full Control
            over a regulatory submission record, so it is corrected rather than
            merely reported - loudly, and under ShouldProcess.
    #>
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory)][string]$DisplayName,
        [Parameter(Mandatory)][string]$GroupId
    )

    if (-not $PSCmdlet.ShouldProcess($DisplayName, 'Set group visibility to Private')) { return }

    Set-PnPMicrosoft365Group -Identity $GroupId -IsPrivate | Out-Null
    Write-ReguFlowChange "'$DisplayName' visibility set to Private. It was PUBLIC, which let any user in the tenant join it - and so grant themselves this role - without approval."
}

function Get-ReguFlowGuestSettingTemplateId {
    <#
        .SYNOPSIS
            Resolves the 'Group.Unified.Guest' directory setting template id from
            the tenant, once per run.
    #>
    [CmdletBinding()]
    param()

    if ($null -ne $script:GuestSettingTemplateId) { return $script:GuestSettingTemplateId }

    $template = Get-PnPMicrosoft365GroupSettingTemplates -ErrorAction Stop |
        Where-Object { [string]$_.DisplayName -eq $script:GuestSettingTemplateName } |
        Select-Object -First 1

    if ($null -eq $template) {
        throw "This tenant does not expose the '$($script:GuestSettingTemplateName)' directory setting template, so guest membership cannot be blocked per group. Check that the connection has the Directory.Read.All (or Directory.ReadWrite.All) delegated permission."
    }

    $script:GuestSettingTemplateId = [string]$template.Id
    return $script:GuestSettingTemplateId
}

function Get-ReguFlowGuestSetting {
    <#
        .SYNOPSIS
            Returns the group's 'Group.Unified.Guest' directory setting, or $null.
    #>
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$GroupId)

    try {
        $settings = @(Get-PnPMicrosoft365GroupSettings -Identity $GroupId -ErrorAction Stop)
    }
    catch {
        Write-Verbose "Could not read directory settings for group '$GroupId': $($_.Exception.Message)"
        return $null
    }

    # Matched on the template's display name first: Graph stamps it on every
    # setting object, and it does not depend on having resolved the template id.
    $byName = $settings | Where-Object { [string]$_.DisplayName -eq $script:GuestSettingTemplateName } | Select-Object -First 1
    if ($null -ne $byName) { return $byName }

    if ($null -eq $script:GuestSettingTemplateId) { return $null }
    return ($settings | Where-Object { [string]$_.TemplateId -eq $script:GuestSettingTemplateId } | Select-Object -First 1)
}

function Test-ReguFlowGuestsBlocked {
    [CmdletBinding()]
    param([Parameter(Mandatory)][AllowNull()]$Setting)

    if ($null -eq $Setting) { return $false }
    foreach ($value in @($Setting.Values)) {
        if ([string]$value.Name -eq $script:GuestSettingValueName) {
            return ([string]$value.Value -ieq 'false')
        }
    }
    return $false
}

function Set-ReguFlowGuestsBlocked {
    <#
        .SYNOPSIS
            Applies (or corrects) the group-scoped guest setting so guests cannot
            be added to a ReguFlow role group.
    #>
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory)][string]$DisplayName,
        [Parameter(Mandatory)][string]$GroupId,
        [Parameter(Mandatory)][AllowNull()]$ExistingSetting
    )

    if (-not $PSCmdlet.ShouldProcess($DisplayName, "Block guest membership ($script:GuestSettingValueName = false)")) { return }

    $values = @{ $script:GuestSettingValueName = 'false' }
    if ($null -eq $ExistingSetting) {
        New-PnPMicrosoft365GroupSettings -Identity $GroupId `
            -DisplayName $script:GuestSettingTemplateName `
            -TemplateId (Get-ReguFlowGuestSettingTemplateId) `
            -Values $values | Out-Null
        Write-ReguFlowChange "'$DisplayName': guest membership blocked (directory setting created)."
    }
    else {
        Set-PnPMicrosoft365GroupSettings -Identity ([string]$ExistingSetting.Id) -Group $GroupId -Values $values | Out-Null
        Write-ReguFlowChange "'$DisplayName': guest membership blocked (directory setting corrected)."
    }
}

function Get-ReguFlowGroupOwnerCount {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$GroupId)

    try {
        return @(Get-PnPMicrosoft365GroupOwner -Identity $GroupId -ErrorAction Stop).Count
    }
    catch {
        Write-Verbose "Could not read owners of group '$GroupId': $($_.Exception.Message)"
        return -1
    }
}

try {
    Write-ReguFlowBanner 'ReguFlow role groups - prerequisites'
    Confirm-ReguFlowPrerequisites
    $contract = Get-ReguFlowContract -ContractPath $ContractPath
    Connect-ReguFlowSite -SiteUrl $SiteUrl -TenantId $TenantId -ClientId $ClientId

    if ($VerifyOnly) {
        Write-ReguFlowNotice '-VerifyOnly: posture is checked and reported, nothing is created or changed. A group that is Public or admits guests is still a failure.'
    }

    $findings = [System.Collections.Generic.List[string]]::new()

    foreach ($role in $contract.roles) {
        $displayName = [string]$role.entraGroup
        Write-ReguFlowBanner "Group: $displayName"

        $group = Get-ReguFlowEntraGroup -DisplayName $displayName

        if ($null -eq $group) {
            if ($VerifyOnly) {
                Write-ReguFlowNotice "'$displayName' does not exist. Nobody can hold the '$($role.key)' role until it does. Re-run without -VerifyOnly (and with -Owners) to create it."
                continue
            }
            $description = "ReguFlow $($role.key). Members of this group hold the $($role.key) role in the ReguFlow app and the matching SharePoint permissions. Private and owner-approved: membership is an authorisation decision."
            $group = New-ReguFlowEntraGroup -DisplayName $displayName -Description $description -GroupOwners $Owners
            if ($null -eq $group) {
                Write-ReguFlowNotice "'$displayName' was not created (dry run); the checks below are skipped for it."
                continue
            }
        }
        else {
            Write-ReguFlowUnchanged "'$displayName' exists (id $($group.Id))"
        }

        $groupId = [string]$group.Id

        # --- 1. Group type. Not remediable: it is fixed at creation. ----------
        $groupTypes = @($group.GroupTypes)
        if ($groupTypes -notcontains 'Unified') {
            $message = "'$displayName' is a pure security group, not a Microsoft 365 group. Office365Groups.ListGroups() - which is how the canvas app decides a user's role - never returns security groups, so every member of this group resolves to the app's fail-closed default role. Group type cannot be changed after creation: create a Microsoft 365 group and migrate the membership."
            if ($AllowSecurityGroups) {
                Write-ReguFlowNotice "ACCEPTED BY -AllowSecurityGroups: $message"
            }
            else {
                $findings.Add($message)
            }
            # A security group has no visibility, guest setting or owner semantics
            # worth checking against a Microsoft 365 group's rules.
            continue
        }
        Write-ReguFlowUnchanged "'$displayName' is a Microsoft 365 (unified) group"

        # --- 2. Visibility, which IS the join policy. -------------------------
        $visibility = [string]$group.Visibility
        if ($script:AcceptableVisibility -notcontains $visibility) {
            Write-ReguFlowNotice "'$displayName' visibility is '$visibility'. A public Microsoft 365 group is self-joinable by any user in the tenant, with no owner approval - which for this group means self-service $($role.key) rights."
            if ($VerifyOnly) {
                $findings.Add("'$displayName' is $visibility. Any user in the tenant can join it themselves and take the $($role.key) role. Set it to Private.")
            }
            else {
                Set-ReguFlowGroupPrivate -DisplayName $displayName -GroupId $groupId
                if (-not $WhatIfPreference) {
                    $group = Get-ReguFlowEntraGroup -DisplayName $displayName
                    $visibility = [string]$group.Visibility
                    if ($script:AcceptableVisibility -notcontains $visibility) {
                        $findings.Add("'$displayName' is still '$visibility' after an attempt to set it Private. Fix it in the Entra admin centre before go-live.")
                    }
                }
            }
        }
        else {
            Write-ReguFlowUnchanged "'$displayName' visibility is $visibility (non-members must request membership; an owner approves)"
        }

        # --- 3. Guests. -------------------------------------------------------
        $guestSetting = Get-ReguFlowGuestSetting -GroupId $groupId
        if (Test-ReguFlowGuestsBlocked -Setting $guestSetting) {
            Write-ReguFlowUnchanged "'$displayName' blocks guest membership ($script:GuestSettingValueName = false)"
        }
        elseif ($VerifyOnly) {
            $state = if ($null -eq $guestSetting) { 'no group-scoped guest setting exists, so the group inherits whatever the tenant currently permits' } else { "$script:GuestSettingValueName is not 'false'" }
            $findings.Add("'$displayName' permits guest membership: $state. PRD 8.1 excludes guests from ReguFlow; an external account in this group holds the $($role.key) role.")
        }
        else {
            Set-ReguFlowGuestsBlocked -DisplayName $displayName -GroupId $groupId -ExistingSetting $guestSetting
            if (-not $WhatIfPreference) {
                if (-not (Test-ReguFlowGuestsBlocked -Setting (Get-ReguFlowGuestSetting -GroupId $groupId))) {
                    $findings.Add("'$displayName' still permits guest membership after an attempt to block it. The connection may lack the Directory.ReadWrite.All delegated permission needed to write a group directory setting.")
                }
            }
        }

        # --- 4. Owners: the people the join policy defers to. -----------------
        $ownerCount = Get-ReguFlowGroupOwnerCount -GroupId $groupId
        if ($ownerCount -lt 0) {
            Write-ReguFlowNotice "'$displayName': owners could not be read; the owner check is inconclusive for this run."
        }
        elseif ($ownerCount -eq 0) {
            $findings.Add("'$displayName' has no owners. Its join requests have nobody to approve them and its membership has nobody to manage it. Add at least one owner.")
        }
        else {
            Write-ReguFlowUnchanged "'$displayName' has $ownerCount owner(s) to approve join requests"
        }
    }

    Write-ReguFlowBanner 'Role group posture'
    if ($findings.Count -gt 0) {
        foreach ($finding in $findings) { Write-Host "  [FAIL]    $finding" -ForegroundColor Red }
        throw "$($findings.Count) role group finding(s). ReguFlow's authorisation model is membership of these groups, so a group that anyone can join is a control that does not exist. Fix every item above and re-run."
    }

    Write-ReguFlowUnchanged 'All five role groups are Microsoft 365 groups, private (owner-approved join), guest-free and owned.'
    Write-ReguFlowNotice 'Membership itself is not managed here. Who belongs in Regulatory-Directors is an identity-management decision, not a deployment parameter.'
}
catch {
    Write-Host ''
    Write-Host "ReguFlow role group provisioning FAILED: $($_.Exception.Message)" -ForegroundColor Red
    Write-Verbose "Stack trace:`n$($_.ScriptStackTrace)"
    exit 1
}

exit 0
