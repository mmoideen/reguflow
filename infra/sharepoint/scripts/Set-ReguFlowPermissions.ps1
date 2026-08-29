#Requires -Version 7.0
<#
    .SYNOPSIS
        Applies the ReguFlow permission model from contracts/reguflow.contract.json.

    .DESCRIPTION
        For every container in the contract (Document Registry, Review Assignments,
        Audit Log, ReguFlow System State, eCTD Documents) this script:

          1. creates the SharePoint group named in roles[].sharePointGroup if it is
             missing, and maps roles[].entraGroup into it using the claim string
             that matches the Entra group's actual TYPE;
          2. breaks role inheritance on the list without copying the inherited
             assignments, so a first run starts from an empty ACL;
          3. grants each of the five roles exactly the permission level the
             contract specifies, plus the flow service account;
          4. ENUMERATES the resulting ACL and removes every principal the contract
             does not name, on every run, whether or not inheritance was already
             broken.

        It is idempotent: every step reads current state first and only acts on a
        delta, so re-running produces no changes and no errors.

        FIVE CONTROLS THAT DESERVE EXPLANATION
        ======================================

        (1) DocumentReviewers -> ReviewAssignments = "ContributeOwnItemsOnly"

            SharePoint has no way to scope edit rights by an arbitrary person
            column. There is no ACL that says "this user may edit rows where the
            Reviewer column equals them". The closest native control is the list
            setting WriteSecurity = 2, "Create items and edit items that were
            created by the user", which scopes editing by the CREATOR (the Author
            field), not by an arbitrary Reviewer column.

            So the control is implemented in two halves and both are required:

              a. this script: a custom role definition cloned from Contribute
                 ("ReguFlow Contribute (Own Items Only)") plus WriteSecurity = 2 on
                 the Review Assignments list;
              b. the Assignment flow (src/flows): after it creates an assignment
                 row as the service account, it stamps item-level permissions on
                 that row granting the assigned Reviewer edit rights.

            Half (a) alone is not sufficient, because assignment rows are created
            by the flow's service account rather than by the reviewer, so
            WriteSecurity = 2 would deny the reviewer any edit at all. Half (b)
            alone is not sufficient either, because without WriteSecurity = 2 a
            reviewer holding Contribute could edit any row whose item-level
            permissions were not stamped (for example rows created by hand during
            a support intervention). Together they fail closed.

        (2) "ReguFlow Audit Writer"

            A least-privilege role definition granting only what a flow needs to
            append a row: view the list, add an item, and reach the site and the
            new-item form over the remote APIs. It deliberately omits
            EditListItems and DeleteListItems, which is the closest SharePoint gets
            to append-only for a service principal.

        (3) Audit Log write access is verified, not assumed

            After the grants are applied the script enumerates every principal with
            write access to the Audit Log and fails unless the set is exactly the
            expected one. See the note on ITAdmins in Test-ReguFlowAuditLogIsProtected.

        (4) The Entra claim string depends on the group TYPE

            SharePoint addresses a directory group by a claim, and the claim is
            different for the two kinds of group:

                Microsoft 365 (unified)  c:0o.c|federateddirectoryclaimprovider|<objectId>
                pure security group      c:0t.c|tenant|<objectId>

            Getting this wrong does not error. Add-PnPGroupMember happily accepts a
            well-formed claim for a principal that does not exist, so the SharePoint
            group ends up holding a phantom member and every real user falls through
            to the app's fail-closed default role.

            ReguFlow needs the groups to be UNIFIED, because the canvas app resolves
            a signed-in user's role through Office365Groups.ListGroups(), which only
            ever returns unified groups. New-ReguFlowGroups.ps1 creates them that
            way. This script does not assume it: it reads groupTypes from the
            directory and emits whichever claim matches, so a tenant that already
            provisioned pure security groups still gets a correct ACL (its users
            will, however, all resolve to the app's fallback role until the groups
            are converted - New-ReguFlowGroups.ps1 says so out loud).

        (5) Permission convergence is real, not aspirational

            Breaking inheritance without copying assignments only produces an empty
            ACL the FIRST time. If anything ever broke inheritance WITH copy - an
            administrator, a site template, a half-completed earlier run - the
            inherited bindings (the site's Members/Contribute group, or
            "Everyone except external users") are now direct, permanent list-level
            grants. Checking HasUniqueRoleAssignments and returning satisfied does
            not see them, and applying the contract's own grants does not touch
            them, so they survive silently across every re-run.

            So after the grants are applied this script enumerates each list's
            RoleAssignments and strips every principal the contract does not name.
            Three exemptions, all narrow and all justified:

              a. the flow service account, which the contract describes in prose
                 rather than in roles[] because it is not a human role;
              b. site collection administrators, who hold full control by a
                 SharePoint invariant no ACL can revoke - removing their binding
                 changes nothing except the audit trail's readability. This set is
                 read from the site at run time, never from a list in this file;
              c. principals holding ONLY 'Limited Access', which SharePoint itself
                 maintains to make item-scoped grants reachable. Removing those
                 would break the item-level permissions the Assignment flow stamps
                 for reviewers.

            Everything else is removed and named in the run output.

    .PARAMETER SiteUrl
        Absolute URL of the target SharePoint site.

    .PARAMETER ServiceAccountUpn
        UPN of the ReguFlow service account running the Power Automate flows. It is
        granted 'ReguFlow Audit Writer' on the Audit Log and 'Contribute' on every
        other container, because the flows read and write those lists as this
        account. Omit it and both grants are skipped with a warning; the flows will
        then fail until the script is re-run with it.

        This matters more than it used to: the convergence pass removes principals
        the contract does not name, so an environment where the flows only worked
        because a stale inherited Members grant survived will stop working - as it
        should - until the service account is granted explicitly.

    .PARAMETER EntraGroupOverride
        Optional hashtable mapping an Entra group name from the contract to the
        exact SharePoint login/claim to use. Both claim shapes are accepted; pass
        whichever matches the group's type:
            @{ 'Regulatory-Directors' = 'c:0o.c|federateddirectoryclaimprovider|<objectId>' }  # Microsoft 365 group
            @{ 'IT-Admins'            = 'c:0t.c|tenant|<objectId>' }                            # pure security group
        Use it when automatic resolution cannot see the group (for example when the
        connection has no Microsoft Graph scopes).

    .PARAMETER WhatIf
        Provided by [CmdletBinding(SupportsShouldProcess)]; not redeclared, because
        a second [switch]$WhatIf would collide with the common parameter.

    .EXAMPLE
        ./Set-ReguFlowPermissions.ps1 -SiteUrl https://contoso.sharepoint.com/sites/RegulatoryAffairs `
                                      -ClientId 00000000-0000-0000-0000-000000000000 `
                                      -ServiceAccountUpn svc-reguflow@contoso.com

    .NOTES
        Required role: site collection administrator (breaking role inheritance and
        creating role definitions are both site-collection operations).
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)]
    [ValidateNotNullOrEmpty()]
    [string]$SiteUrl,

    [string]$TenantId,

    [string]$ClientId,

    [string]$ServiceAccountUpn,

    [string]$ContractPath,

    [hashtable]$EntraGroupOverride = @{}
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0

Import-Module -Name (Join-Path -Path $PSScriptRoot -ChildPath 'ReguFlow.Common.psm1') -Force -ErrorAction Stop

# Name of the cloned-from-Contribute role definition backing ContributeOwnItemsOnly.
$script:OwnItemsRoleName = 'ReguFlow Contribute (Own Items Only)'
$script:AuditWriterRoleName = 'ReguFlow Audit Writer'

# SharePoint manages 'Limited Access' itself when a child scope is granted; it must
# never be added or removed by hand.
$script:SystemRoleNames = @('Limited Access', 'Web-Only Limited Access')

# The two SharePoint claim shapes for an Entra group. Which one is correct is a
# property of the group, not a preference - see control (4) in the header.
$script:UnifiedGroupClaimPrefix  = 'c:0o.c|federateddirectoryclaimprovider|'
$script:SecurityGroupClaimPrefix = 'c:0t.c|tenant|'

# Site collection administrators, read once from the site. Never a literal list.
$script:SiteAdminLogins = $null

# Non-human principals the contract describes in prose rather than in roles[].
$script:ServiceAccountTitles = [System.Collections.Generic.List[string]]::new()
$script:ServiceAccountLogins = [System.Collections.Generic.List[string]]::new()

function Get-ReguFlowObjectProperty {
    <#
        .SYNOPSIS
            Reads a property that may not exist on the object at hand, without
            tripping Set-StrictMode. Different PnP releases return different group
            models from Get-PnPEntraIDGroup / Get-PnPAzureADGroup, so probing has
            to be defensive rather than assumed.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][AllowNull()]$InputObject,
        [Parameter(Mandatory)][string]$Name
    )

    if ($null -eq $InputObject) { return $null }
    $property = $InputObject.PSObject.Properties[$Name]
    if ($null -eq $property) { return $null }
    return $property.Value
}

function Get-ReguFlowGroupClaim {
    <#
        .SYNOPSIS
            Builds the SharePoint claim for a resolved Entra group, chosen by the
            group's type rather than by convention.
        .DESCRIPTION
            A Microsoft 365 (unified) group is addressed through the federated
            directory claim provider; a pure security group through the tenant
            claim provider. Emitting the wrong one does not fail - SharePoint
            stores an unresolvable principal and every real user then falls through
            to the app's fail-closed default role - so the type is read explicitly.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][AllowNull()]$Group,
        [Parameter(Mandatory)][string]$EntraGroupName
    )

    $objectId = [string](Get-ReguFlowObjectProperty -InputObject $Group -Name 'Id')
    if ([string]::IsNullOrWhiteSpace($objectId)) {
        $objectId = [string](Get-ReguFlowObjectProperty -InputObject $Group -Name 'GroupId')
    }
    if ([string]::IsNullOrWhiteSpace($objectId)) { return $null }

    $groupTypes = @(Get-ReguFlowObjectProperty -InputObject $Group -Name 'GroupTypes')
    $isUnified = ($groupTypes -contains 'Unified')

    if ($isUnified) {
        Write-ReguFlowUnchanged "'$EntraGroupName' is a Microsoft 365 (unified) group; using the federated directory claim."
        return "$($script:UnifiedGroupClaimPrefix)$objectId"
    }

    Write-ReguFlowNotice "'$EntraGroupName' is a pure security group, not a Microsoft 365 group. The tenant claim is used so the SharePoint ACL is correct, but Office365Groups.ListGroups() cannot see security groups, so the canvas app will resolve every member of this group to its fail-closed default role. Run New-ReguFlowGroups.ps1 (or convert the group) before go-live."
    return "$($script:SecurityGroupClaimPrefix)$objectId"
}

function Get-ReguFlowRoleDefinitionByName {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Name)

    return (Get-PnPRoleDefinition | Where-Object { $_.Name -eq $Name } | Select-Object -First 1)
}

function New-ReguFlowRoleDefinitionIfMissing {
    <#
        .SYNOPSIS
            Creates a role definition once. Existing definitions are left alone:
            silently re-cloning would discard any deliberate tenant customisation.
    #>
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][string]$Description,
        [string]$CloneFrom,
        [string[]]$Include
    )

    $existing = Get-ReguFlowRoleDefinitionByName -Name $Name
    if ($null -ne $existing) {
        Write-ReguFlowUnchanged "Role definition '$Name' already exists"
        return
    }

    if (-not $PSCmdlet.ShouldProcess($Name, 'Create SharePoint role definition')) { return }

    if (-not [string]::IsNullOrWhiteSpace($CloneFrom)) {
        $source = Get-ReguFlowRoleDefinitionByName -Name $CloneFrom
        if ($null -eq $source) {
            throw "Cannot create '$Name': the built-in role definition '$CloneFrom' was not found on this site."
        }
        Add-PnPRoleDefinition -RoleName $Name -Clone $source -Description $Description | Out-Null
    }
    else {
        Add-PnPRoleDefinition -RoleName $Name -Include $Include -Description $Description | Out-Null
    }

    Write-ReguFlowChange "Created role definition '$Name'"
}

function Resolve-ReguFlowEntraPrincipal {
    <#
        .SYNOPSIS
            Resolves an Entra group name to the SharePoint login/claim for it.
        .DESCRIPTION
            Order of attempts:
              1. an explicit -EntraGroupOverride entry (always wins);
              2. Microsoft Graph via Get-PnPEntraIDGroup / Get-PnPAzureADGroup,
                 producing the claim that matches the group's TYPE - unified groups
                 get 'c:0o.c|federateddirectoryclaimprovider|<objectId>', pure
                 security groups get 'c:0t.c|tenant|<objectId>'. See control (4) in
                 the header for why hardcoding either one is a silent failure;
              3. the SharePoint people picker (EnsureUser) by display name, which
                 resolves the claim server-side and so is correct for both kinds.
            Returns $null when the group cannot be resolved. That is reported as a
            warning rather than a failure, so a first deployment into a tenant where
            the Entra groups do not exist yet still provisions the schema.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$EntraGroupName,
        [hashtable]$Override = @{}
    )

    if ($Override.ContainsKey($EntraGroupName)) {
        return [string]$Override[$EntraGroupName]
    }

    $graphCmd = Get-Command -Name 'Get-PnPEntraIDGroup' -ErrorAction SilentlyContinue
    if ($null -eq $graphCmd) {
        $graphCmd = Get-Command -Name 'Get-PnPAzureADGroup' -ErrorAction SilentlyContinue
    }
    if ($null -ne $graphCmd) {
        try {
            $group = & $graphCmd -Identity $EntraGroupName -ErrorAction Stop | Select-Object -First 1
            $claim = Get-ReguFlowGroupClaim -Group $group -EntraGroupName $EntraGroupName
            if (-not [string]::IsNullOrWhiteSpace($claim)) { return $claim }
        }
        catch {
            Write-Verbose "Graph lookup for '$EntraGroupName' failed: $($_.Exception.Message)"
        }
    }

    if ($WhatIfPreference) {
        # New-PnPUser performs an EnsureUser, which writes to the site's user
        # information list, so the people-picker fallback is skipped in a dry run.
        Write-Verbose "Dry run: skipping the people-picker fallback for '$EntraGroupName'."
        return $null
    }

    try {
        $ensured = New-PnPUser -LoginName $EntraGroupName -ErrorAction Stop
        if ($null -ne $ensured) { return $ensured.LoginName }
    }
    catch {
        Write-Verbose "People picker lookup for '$EntraGroupName' failed: $($_.Exception.Message)"
    }

    return $null
}

function New-ReguFlowSiteGroupIfMissing {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory)][string]$Title,
        [Parameter(Mandatory)][string]$Description
    )

    $group = Get-ReguFlowSiteGroup -Title $Title
    if ($null -ne $group) {
        Write-ReguFlowUnchanged "SharePoint group '$Title' already exists"
        return $group
    }

    if (-not $PSCmdlet.ShouldProcess($Title, 'Create SharePoint group')) { return $null }

    $group = New-PnPGroup -Title $Title -Description $Description
    Write-ReguFlowChange "Created SharePoint group '$Title'"
    return $group
}

function Add-ReguFlowGroupMemberIfMissing {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory)][string]$GroupTitle,
        [Parameter(Mandatory)][string]$LoginName
    )

    $group = Get-ReguFlowSiteGroup -Title $GroupTitle
    if ($null -eq $group) {
        Write-ReguFlowNotice "Group '$GroupTitle' does not exist yet; membership mapping skipped."
        return
    }

    $users = Get-PnPProperty -ClientObject $group -Property Users
    $already = @($users | Where-Object { $_.LoginName -ieq $LoginName })
    if ($already.Count -gt 0) {
        Write-ReguFlowUnchanged "'$LoginName' is already a member of '$GroupTitle'"
        return
    }

    if (-not $PSCmdlet.ShouldProcess("$GroupTitle <- $LoginName", 'Add member to SharePoint group')) { return }

    Add-PnPGroupMember -Group $GroupTitle -LoginName $LoginName | Out-Null
    Write-ReguFlowChange "Mapped '$LoginName' into '$GroupTitle'"
}

function Set-ReguFlowListInheritanceBroken {
    <#
        .SYNOPSIS
            Breaks role inheritance on a list without copying the inherited ACL.
        .DESCRIPTION
            Only the FIRST break produces an empty ACL. HasUniqueRoleAssignments
            says nothing about what is IN that ACL - inheritance broken WITH copy
            leaves it full of inherited bindings and sets the same flag - so this
            function deliberately does not treat an already-unique list as done.
            Convergence is Remove-ReguFlowUndeclaredListPrincipal's job and it runs
            unconditionally afterwards.

            Returns $true when the list's ACL is unique (already, or as a result of
            this call), which is the precondition for granting anything on it.
    #>
    [CmdletBinding(SupportsShouldProcess)]
    param([Parameter(Mandatory)][string]$ListTitle)

    $list = Get-PnPList -Identity $ListTitle -ErrorAction Stop
    $hasUnique = Get-PnPProperty -ClientObject $list -Property HasUniqueRoleAssignments
    if ($hasUnique) {
        Write-ReguFlowUnchanged "'$ListTitle' already has unique role assignments (its contents are reconciled below, not assumed)"
        return $true
    }

    if (-not $PSCmdlet.ShouldProcess($ListTitle, 'Break role inheritance (without copying assignments)')) { return $false }

    Set-PnPList -Identity $ListTitle -BreakRoleInheritance -CopyRoleAssignments:$false -ClearSubscopes:$true
    Write-ReguFlowChange "Broke role inheritance on '$ListTitle'"
    return $true
}

function Get-ReguFlowListAcl {
    <#
        .SYNOPSIS
            Returns every principal bound to a list, with its non-system role
            names. One round trip per list instead of one per (list, principal).
        .DESCRIPTION
            'Limited Access' and 'Web-Only Limited Access' are stripped from Roles
            because SharePoint maintains them itself to keep item-scoped grants
            reachable. A principal left with an empty Roles array therefore holds
            nothing this script may touch.
    #>
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$ListTitle)

    $list = Get-PnPList -Identity $ListTitle -ErrorAction Stop
    $assignments = Get-PnPProperty -ClientObject $list -Property RoleAssignments

    $acl = [System.Collections.Generic.List[object]]::new()
    foreach ($assignment in $assignments) {
        $member = Get-PnPProperty -ClientObject $assignment -Property Member
        $bindings = Get-PnPProperty -ClientObject $assignment -Property RoleDefinitionBindings
        $roles = @($bindings | ForEach-Object { $_.Name } | Where-Object { $script:SystemRoleNames -notcontains $_ })

        $principalType = 'User'
        try { $principalType = [string](Get-PnPProperty -ClientObject $member -Property PrincipalType) }
        catch { Write-Verbose "PrincipalType unavailable for '$($member.Title)' on '$ListTitle': $($_.Exception.Message)" }

        $loginName = ''
        try { $loginName = [string](Get-PnPProperty -ClientObject $member -Property LoginName) }
        catch { Write-Verbose "LoginName unavailable for '$($member.Title)' on '$ListTitle': $($_.Exception.Message)" }

        $acl.Add([pscustomobject]@{
                Title         = [string]$member.Title
                LoginName     = $loginName
                PrincipalType = $principalType
                Roles         = $roles
            })
    }
    return $acl.ToArray()
}

function Get-ReguFlowListRoleBinding {
    <#
        .SYNOPSIS
            Returns the current, non-system role names bound to a principal on a
            list, or $null when the principal has no assignment at all.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$ListTitle,
        [Parameter(Mandatory)][string]$PrincipalTitle
    )

    foreach ($entry in (Get-ReguFlowListAcl -ListTitle $ListTitle)) {
        if ($entry.Title -ieq $PrincipalTitle) { return $entry.Roles }
    }
    return $null
}

function Get-ReguFlowSiteUser {
    <#
        .SYNOPSIS
            Finds an existing site user by UPN WITHOUT ensuring one.
        .DESCRIPTION
            New-PnPUser is the usual way to turn a UPN into a site user, but it
            performs an EnsureUser, which is a write to the site's User Information
            List. This is the read-only half, used where the identity is needed but
            a write is not permitted - notably under -WhatIf. Returns $null when the
            account has never touched this site.
    #>
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$UserPrincipalName)

    try {
        $user = Get-PnPUser -Identity $UserPrincipalName -ErrorAction Stop | Select-Object -First 1
        if ($null -ne $user) { return $user }
    }
    catch {
        Write-Verbose "'$UserPrincipalName' is not yet a user of this site: $($_.Exception.Message)"
    }
    return $null
}

function Get-ReguFlowSiteCollectionAdminLogin {
    <#
        .SYNOPSIS
            Logins of the site's collection administrators, read from the site once
            per run.
        .DESCRIPTION
            These principals hold full control by a SharePoint invariant that no
            ACL can revoke, so a direct binding for one of them grants nothing they
            did not already have. That is why they are exempt from convergence and
            from the Audit Log writer check - and why the exemption is derived from
            the live site rather than from any list a person can edit.
    #>
    [CmdletBinding()]
    param()

    if ($null -ne $script:SiteAdminLogins) { return $script:SiteAdminLogins }

    $logins = [System.Collections.Generic.List[string]]::new()
    try {
        foreach ($admin in @(Get-PnPSiteCollectionAdmin -ErrorAction Stop)) {
            $login = [string](Get-ReguFlowObjectProperty -InputObject $admin -Name 'LoginName')
            if (-not [string]::IsNullOrWhiteSpace($login)) { $logins.Add($login) }
        }
        Write-ReguFlowUnchanged "$($logins.Count) site collection administrator(s) identified; they are exempt from convergence (SharePoint grants them full control regardless of any ACL)."
    }
    catch {
        Write-ReguFlowNotice "Could not enumerate site collection administrators: $($_.Exception.Message). Convergence will fall back to removing every principal the contract does not name, which may strip the deploying administrator's own direct binding - harmless, but noisy."
    }

    $script:SiteAdminLogins = $logins.ToArray()
    return $script:SiteAdminLogins
}

function Test-ReguFlowPrincipalIsSiteAdmin {
    [CmdletBinding()]
    param([Parameter(Mandatory)][AllowNull()][object]$Principal)

    if ($null -eq $Principal) { return $false }
    $login = [string]$Principal.LoginName
    if ([string]::IsNullOrWhiteSpace($login)) { return $false }
    return (@(Get-ReguFlowSiteCollectionAdminLogin) -contains $login)
}

function Remove-ReguFlowUndeclaredListPrincipal {
    <#
        .SYNOPSIS
            Makes the list's ACL converge on the contract: every principal the
            contract does not name loses every non-system role it holds.
        .DESCRIPTION
            This is the step that makes "any binding the contract does not mention
            is removed on every run" true rather than aspirational. See control (5)
            in the header for the three exemptions and why each one is narrow.

            Returns the descriptions of what was (or would be) removed, so the
            caller can report a site-wide summary.
    #>
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory)][string]$ListTitle,
        [Parameter(Mandatory)][AllowEmptyCollection()][string[]]$DeclaredTitle
    )

    $removed = [System.Collections.Generic.List[string]]::new()

    foreach ($entry in (Get-ReguFlowListAcl -ListTitle $ListTitle)) {
        # Exemption (c): SharePoint's own bookkeeping for item-scoped grants.
        if ($entry.Roles.Count -eq 0) { continue }

        # Exemptions (a) and (b): contract principals plus the service account, and
        # site collection administrators.
        if ($DeclaredTitle -contains $entry.Title) { continue }
        if ($script:ServiceAccountLogins -contains $entry.LoginName) { continue }
        if (Test-ReguFlowPrincipalIsSiteAdmin -Principal $entry) {
            Write-ReguFlowNotice "$ListTitle : '$($entry.Title)' holds $($entry.Roles -join ', ') directly, but is a site collection administrator and therefore already has unrestricted access. Left in place; SharePoint would grant it anyway."
            continue
        }

        $acted = [System.Collections.Generic.List[string]]::new()
        foreach ($roleName in $entry.Roles) {
            if (-not $PSCmdlet.ShouldProcess("$ListTitle / $($entry.Title)", "Remove role '$roleName' (principal is not in the contract)")) {
                # Under -WhatIf this is the reporting path; if a human answered No
                # at a Confirm prompt it is a deliberate decline. Either way the
                # binding is only claimed as removed when it actually was.
                if ($WhatIfPreference) { $acted.Add($roleName) }
                continue
            }

            if ($entry.PrincipalType -eq 'SharePointGroup') {
                Set-PnPListPermission -Identity $ListTitle -Group $entry.Title -RemoveRole $roleName
            }
            elseif (-not [string]::IsNullOrWhiteSpace($entry.LoginName)) {
                Set-PnPListPermission -Identity $ListTitle -User $entry.LoginName -RemoveRole $roleName
            }
            else {
                Write-ReguFlowNotice "$ListTitle : cannot remove '$roleName' from '$($entry.Title)' - the principal exposes neither a SharePoint group name nor a login name. Remove it by hand."
                continue
            }
            $acted.Add($roleName)
        }

        if ($acted.Count -eq 0) { continue }

        $removed.Add("$ListTitle / $($entry.Title) -> $($acted -join ', ')")
        if ($WhatIfPreference) {
            Write-ReguFlowNotice "$ListTitle : would remove '$($entry.Title)' ($($acted -join ', ')) - not named by the contract."
        }
        else {
            Write-ReguFlowChange "$ListTitle : removed '$($entry.Title)' ($($acted -join ', ')) - not named by the contract."
        }
    }

    if ($removed.Count -eq 0) {
        Write-ReguFlowUnchanged "$ListTitle : ACL already contains only contract principals"
    }
    return $removed.ToArray()
}

function Set-ReguFlowListPermission {
    <#
        .SYNOPSIS
            Makes a principal's bindings on a list exactly match $RoleName.
            Pass an empty RoleName to strip the principal's access entirely
            (the contract's "None").
    #>
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory)][string]$ListTitle,
        [Parameter(Mandatory)][string]$GroupTitle,
        [AllowEmptyString()][string]$RoleName
    )

    $current = Get-ReguFlowListRoleBinding -ListTitle $ListTitle -PrincipalTitle $GroupTitle
    $currentNames = @()
    if ($null -ne $current) { $currentNames = @($current) }

    if ([string]::IsNullOrWhiteSpace($RoleName)) {
        if ($currentNames.Count -eq 0) {
            Write-ReguFlowUnchanged "$ListTitle / $GroupTitle : no access (contract says None)"
            return
        }
        foreach ($name in $currentNames) {
            if ($PSCmdlet.ShouldProcess("$ListTitle / $GroupTitle", "Remove role '$name'")) {
                Set-PnPListPermission -Identity $ListTitle -Group $GroupTitle -RemoveRole $name
            }
        }
        if ($WhatIfPreference) {
            Write-ReguFlowNotice "$ListTitle / $GroupTitle : would remove $($currentNames -join ', ') (contract says None)"
        }
        else {
            Write-ReguFlowChange "$ListTitle / $GroupTitle : removed $($currentNames -join ', ') (contract says None)"
        }
        return
    }

    $toRemove = @($currentNames | Where-Object { $_ -ne $RoleName })
    $needsAdd = ($currentNames -notcontains $RoleName)

    if (-not $needsAdd -and $toRemove.Count -eq 0) {
        Write-ReguFlowUnchanged "$ListTitle / $GroupTitle : $RoleName"
        return
    }

    if ($needsAdd) {
        if ($PSCmdlet.ShouldProcess("$ListTitle / $GroupTitle", "Grant role '$RoleName'")) {
            Set-PnPListPermission -Identity $ListTitle -Group $GroupTitle -AddRole $RoleName
        }
    }
    foreach ($name in $toRemove) {
        if ($PSCmdlet.ShouldProcess("$ListTitle / $GroupTitle", "Remove role '$name' (not in contract)")) {
            Set-PnPListPermission -Identity $ListTitle -Group $GroupTitle -RemoveRole $name
        }
    }
    if ($WhatIfPreference) {
        Write-ReguFlowNotice "$ListTitle / $GroupTitle : would become $RoleName"
    }
    else {
        Write-ReguFlowChange "$ListTitle / $GroupTitle : $RoleName"
    }
}

function Set-ReguFlowListPermissionForUser {
    <#
        .SYNOPSIS
            Makes a user's bindings on a list exactly match $RoleName, adding what
            is missing and removing anything else.
        .DESCRIPTION
            Exact rather than additive on purpose: the service account must not
            keep a wider role it was granted by an earlier version of this script
            or by hand. On the Audit Log in particular, "already has Full Control,
            so nothing to do" would defeat the append-only control the least-
            privilege 'ReguFlow Audit Writer' definition exists to enforce.
    #>
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory)][string]$ListTitle,
        [Parameter(Mandatory)][string]$UserPrincipalName,
        [Parameter(Mandatory)][string]$RoleName
    )

    $user = New-PnPUser -LoginName $UserPrincipalName -ErrorAction Stop
    $current = Get-ReguFlowListRoleBinding -ListTitle $ListTitle -PrincipalTitle $user.Title
    $currentNames = @()
    if ($null -ne $current) { $currentNames = @($current) }

    $toRemove = @($currentNames | Where-Object { $_ -ne $RoleName })
    $needsAdd = ($currentNames -notcontains $RoleName)

    if (-not $needsAdd -and $toRemove.Count -eq 0) {
        Write-ReguFlowUnchanged "$ListTitle / $UserPrincipalName : $RoleName"
        return
    }

    if ($needsAdd) {
        if ($PSCmdlet.ShouldProcess("$ListTitle / $UserPrincipalName", "Grant role '$RoleName'")) {
            Set-PnPListPermission -Identity $ListTitle -User $UserPrincipalName -AddRole $RoleName
        }
    }
    foreach ($name in $toRemove) {
        if ($PSCmdlet.ShouldProcess("$ListTitle / $UserPrincipalName", "Remove role '$name' (wider than this account needs)")) {
            Set-PnPListPermission -Identity $ListTitle -User $UserPrincipalName -RemoveRole $name
        }
    }
    Write-ReguFlowChange "$ListTitle / $UserPrincipalName : $RoleName"
}

function Set-ReguFlowWriteSecurity {
    <#
        .SYNOPSIS
            Sets List.WriteSecurity. 2 = "Create items and edit items that were
            created by the user". Half (a) of the ContributeOwnItemsOnly control -
            see the header block.
    #>
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory)][string]$ListTitle,
        [Parameter(Mandatory)][ValidateSet(1, 2, 4)][int]$WriteSecurity
    )

    $list = Get-PnPList -Identity $ListTitle -ErrorAction Stop
    $current = Get-PnPProperty -ClientObject $list -Property WriteSecurity
    if ($current -eq $WriteSecurity) {
        Write-ReguFlowUnchanged "'$ListTitle' WriteSecurity is already $WriteSecurity"
        return
    }

    if (-not $PSCmdlet.ShouldProcess($ListTitle, "Set WriteSecurity to $WriteSecurity")) { return }

    $list.WriteSecurity = $WriteSecurity
    $list.Update()
    Invoke-PnPQuery
    Write-ReguFlowChange "'$ListTitle' WriteSecurity set to $WriteSecurity (was $current)"
}

function Get-ReguFlowWriteCapableRoleName {
    <#
        .SYNOPSIS
            Names of the site's role definitions that grant any form of write.
    #>
    [CmdletBinding()]
    param()

    $writeKinds = @('AddListItems', 'EditListItems', 'DeleteListItems', 'ManageLists', 'ManagePermissions', 'ManageWeb')
    $names = [System.Collections.Generic.List[string]]::new()

    foreach ($definition in (Get-PnPRoleDefinition)) {
        $grantsWrite = $false
        try {
            foreach ($kind in $writeKinds) {
                if ($definition.BasePermissions.Has([Microsoft.SharePoint.Client.PermissionKind]$kind)) {
                    $grantsWrite = $true
                    break
                }
            }
        }
        catch {
            # BasePermissions could not be inspected on this build; fall back to the
            # well-known write-capable names rather than reporting a false negative.
            Write-Verbose "BasePermissions unavailable for '$($definition.Name)': $($_.Exception.Message)"
            $grantsWrite = @('Full Control', 'Design', 'Edit', 'Contribute', $script:OwnItemsRoleName, $script:AuditWriterRoleName) -contains $definition.Name
        }
        if ($grantsWrite) { $names.Add($definition.Name) }
    }
    return $names
}

function Test-ReguFlowAuditLogIsProtected {
    <#
        .SYNOPSIS
            Verifies that only the expected principals can write to the Audit Log.
        .DESCRIPTION
            NFR 8.1 requires the audit log to be written only by the service
            account. Two principals are nevertheless expected to hold write:

              * the ReguFlow service account, through 'ReguFlow Audit Writer' -
                this is the intended writer;
              * ReguFlow Administrators, because contracts/reguflow.contract.json
                grants ITAdmins FullControl on AuditLog. That is a break-glass
                administrative grant, not an application path, and it is reported
                loudly on every run so it stays a conscious decision. Remove
                ITAdmins from the contract if your compliance posture forbids it.

            THE SITE COLLECTION ADMINISTRATOR ACE
            =====================================
            Breaking role inheritance with copyRoleAssignments = false does not
            leave an empty ACL. SharePoint refuses to orphan a securable object, so
            it clears the inherited assignments and then grants the CALLER Full
            Control directly. On a first, entirely clean deployment the Audit Log
            therefore ends the provisioning run with a direct Full Control binding
            for the administrator who ran Deploy-ReguFlow.ps1 - a principal that a
            naive enumeration classifies as an unexpected writer, failing the very
            first deployment on an artifact of its own previous step.

            The fix is not to add that person to an allowlist. A static allowlist of
            humans is exactly the wrong control here: it would have to be edited per
            environment, it would outlive whoever was named in it, and every future
            unexpected writer could be silenced the same way.

            Instead the exemption is derived from a PROPERTY of the principal, read
            from the live site: is it a site collection administrator? A site
            collection administrator holds full control over every list on the site
            by a SharePoint invariant that no ACL can revoke, so the direct binding
            grants nothing that removing it would take away. It is reported loudly
            on every run, and the compensating control for that whole class of
            access is the native Microsoft 365 unified audit log (PRD 8.4), not this
            ACL.

            Any OTHER principal holding write access is a genuine finding and fails
            the script.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$ListTitle,
        [Parameter(Mandatory)][AllowEmptyCollection()][string[]]$ExpectedWriters
    )

    $writeRoles = Get-ReguFlowWriteCapableRoleName

    $unexpected = [System.Collections.Generic.List[string]]::new()
    foreach ($entry in (Get-ReguFlowListAcl -ListTitle $ListTitle)) {
        $writeBindings = @($entry.Roles | Where-Object { $writeRoles -contains $_ })
        if ($writeBindings.Count -eq 0) { continue }

        if ($ExpectedWriters -contains $entry.Title) {
            Write-ReguFlowNotice "$ListTitle : '$($entry.Title)' holds $($writeBindings -join ', ') - expected writer."
            continue
        }

        if (Test-ReguFlowPrincipalIsSiteAdmin -Principal $entry) {
            Write-ReguFlowNotice "$ListTitle : '$($entry.Title)' holds $($writeBindings -join ', ') directly, but is a SITE COLLECTION ADMINISTRATOR. SharePoint grants that principal full control over every list regardless of any ACL, so the binding adds no privilege - it is an artifact of BreakRoleInheritance(copyRoleAssignments: false), which grants the caller Full Control so the list is not left orphaned. Not a finding. The compensating control for site-admin access is the tenant unified audit log (PRD 8.4)."
            continue
        }

        $unexpected.Add("$($entry.Title) -> $($writeBindings -join ', ')")
    }

    if ($unexpected.Count -gt 0) {
        throw "Audit Log write access check FAILED. Unexpected principal(s) with write access: $($unexpected -join '; '). NFR 8.1 requires the audit log to be writable only by the ReguFlow service account. Do NOT resolve this by adding a person to an allowlist: either remove the binding, or record why the principal belongs in contracts/reguflow.contract.json."
    }

    Write-ReguFlowUnchanged "$ListTitle : no unexpected principal holds write access"
}

try {
    Write-ReguFlowBanner 'ReguFlow permissions - prerequisites'
    Confirm-ReguFlowPrerequisites
    $contract = Get-ReguFlowContract -ContractPath $ContractPath
    $titleMap = Get-ReguFlowContainerTitleMap -Contract $contract

    Connect-ReguFlowSite -SiteUrl $SiteUrl -TenantId $TenantId -ClientId $ClientId

    # ------------------------------------------------------------------
    # Custom role definitions.
    # ------------------------------------------------------------------
    Write-ReguFlowBanner 'Role definitions'
    New-ReguFlowRoleDefinitionIfMissing -Name $script:OwnItemsRoleName `
        -CloneFrom 'Contribute' `
        -Description 'ReguFlow: clone of Contribute, used together with List.WriteSecurity=2 and flow-stamped item-level permissions so reviewers can only edit their own review rows. SharePoint cannot scope edit rights by an arbitrary Reviewer person column.'

    # Least privilege for an append-only writer: read the list, add an item, reach
    # the site, render the new-item form, and call the remote APIs the Power
    # Automate SharePoint connector uses. No EditListItems. No DeleteListItems.
    New-ReguFlowRoleDefinitionIfMissing -Name $script:AuditWriterRoleName `
        -Include @('ViewListItems', 'AddListItems', 'ViewFormPages', 'ViewPages', 'Open', 'UseRemoteAPIs') `
        -Description 'ReguFlow: least-privilege append-only writer for the Audit Log. Grants add but not edit or delete. Intended solely for the ReguFlow service account.'

    # ------------------------------------------------------------------
    # SharePoint groups and their Entra mapping.
    # ------------------------------------------------------------------
    Write-ReguFlowBanner 'Groups and Entra mapping'
    $unresolvedGroups = [System.Collections.Generic.List[string]]::new()
    foreach ($role in $contract.roles) {
        New-ReguFlowSiteGroupIfMissing -Title $role.sharePointGroup `
            -Description "ReguFlow $($role.key). Mapped to the Entra group '$($role.entraGroup)'." | Out-Null

        $login = Resolve-ReguFlowEntraPrincipal -EntraGroupName $role.entraGroup -Override $EntraGroupOverride
        if ([string]::IsNullOrWhiteSpace($login)) {
            $unresolvedGroups.Add($role.entraGroup)
            Write-ReguFlowNotice "Could not resolve Entra group '$($role.entraGroup)'. '$($role.sharePointGroup)' was created but left empty."
            continue
        }
        Add-ReguFlowGroupMemberIfMissing -GroupTitle $role.sharePointGroup -LoginName $login
    }

    # ------------------------------------------------------------------
    # Break inheritance, then apply the contract's grants.
    # ------------------------------------------------------------------
    Write-ReguFlowBanner 'Breaking role inheritance'
    $readyTitles = [System.Collections.Generic.List[string]]::new()
    foreach ($container in (Get-ReguFlowContainer -Contract $contract)) {
        if (-not (Test-ReguFlowContainerReady -Title $container.title -IsDryRun:$WhatIfPreference)) { continue }
        $readyTitles.Add($container.title)
        Set-ReguFlowListInheritanceBroken -ListTitle $container.title | Out-Null
    }

    Write-ReguFlowBanner 'Applying list permissions'
    $roleNameMap = @{
        'FullControl'            = 'Full Control'
        'Contribute'             = 'Contribute'
        'Read'                   = 'Read'
        'ContributeOwnItemsOnly' = $script:OwnItemsRoleName
        'None'                   = ''
    }

    foreach ($role in $contract.roles) {
        foreach ($listKey in $role.listPermissions.Keys) {
            if (-not $titleMap.ContainsKey($listKey)) {
                throw "Contract role '$($role.key)' references container key '$listKey', which is not defined in lists[] or libraries[]."
            }
            $listTitle = $titleMap[$listKey]
            if (-not $readyTitles.Contains($listTitle)) { continue }
            $permission = [string]$role.listPermissions[$listKey]
            if (-not $roleNameMap.ContainsKey($permission)) {
                throw "Contract role '$($role.key)' requests permission '$permission' on '$listKey', which this script does not know how to grant. Extend `$roleNameMap deliberately rather than guessing."
            }
            Set-ReguFlowListPermission -ListTitle $listTitle `
                -GroupTitle $role.sharePointGroup `
                -RoleName $roleNameMap[$permission]
        }
    }

    # ------------------------------------------------------------------
    # Half (a) of ContributeOwnItemsOnly. See the header block.
    # ------------------------------------------------------------------
    Write-ReguFlowBanner 'Review Assignments item-level write scoping'
    if ($readyTitles.Contains($titleMap['ReviewAssignments'])) {
        Set-ReguFlowWriteSecurity -ListTitle $titleMap['ReviewAssignments'] -WriteSecurity 2
    }
    Write-ReguFlowNotice 'Reminder: WriteSecurity=2 scopes editing by the item CREATOR, not by the Reviewer column. The Assignment flow must stamp item-level permissions granting the assigned reviewer edit rights on their own row, otherwise reviewers cannot edit assignments created by the service account.'

    # ------------------------------------------------------------------
    # The flow service account.
    #
    # It is not in contract roles[] because it is not a human role, but it is in
    # docs/security.md's RBAC table and the flows cannot work without it: they
    # read and write the registry, the assignments, the library and the new
    # System State list as this identity, and append to the Audit Log through the
    # least-privilege 'ReguFlow Audit Writer' definition.
    #
    # Until the convergence pass below existed, an environment where an inherited
    # Members grant had survived a copy-preserving inheritance break gave the
    # service account write access by accident. Convergence removes that, so this
    # grant has to be explicit or the flows stop - which is the correct outcome,
    # just one worth stating before it happens.
    # ------------------------------------------------------------------
    Write-ReguFlowBanner 'Service account grants'
    $auditListTitle = $titleMap['AuditLog']

    if ([string]::IsNullOrWhiteSpace($ServiceAccountUpn)) {
        Write-ReguFlowNotice 'No -ServiceAccountUpn supplied: the Power Automate service account was NOT granted anything. Every flow will fail on its first SharePoint call, and the Audit Logger will not be able to append. Re-run with -ServiceAccountUpn before enabling the flows.'
    }
    else {
        # Read-only lookup first. New-PnPUser performs an EnsureUser, which WRITES
        # the account into the site's user information list, so a dry run must not
        # reach it - but a dry run still needs the account's title to be able to
        # say truthfully what convergence would and would not remove.
        $serviceUser = Get-ReguFlowSiteUser -UserPrincipalName $ServiceAccountUpn
        if ($null -eq $serviceUser -and -not $WhatIfPreference) {
            $serviceUser = New-PnPUser -LoginName $ServiceAccountUpn -ErrorAction Stop
        }

        if ($null -ne $serviceUser) {
            $script:ServiceAccountTitles.Add([string]$serviceUser.Title)
            $script:ServiceAccountLogins.Add([string]$serviceUser.LoginName)
        }

        if ($WhatIfPreference) {
            Write-ReguFlowNotice "Would grant '$ServiceAccountUpn' the '$($script:AuditWriterRoleName)' role on '$auditListTitle' and 'Contribute' on every other container."
        }
        else {
            foreach ($container in (Get-ReguFlowContainer -Contract $contract)) {
                if (-not $readyTitles.Contains($container.title)) { continue }
                $serviceRole = if ($container.title -eq $auditListTitle) { $script:AuditWriterRoleName } else { 'Contribute' }
                Set-ReguFlowListPermissionForUser -ListTitle $container.title `
                    -UserPrincipalName $ServiceAccountUpn `
                    -RoleName $serviceRole
            }
        }
    }

    # ------------------------------------------------------------------
    # Convergence. This is the step that makes docs/security.md's claim - "any
    # binding the contract does not mention is removed on every run" - true.
    # See control (5) in the header.
    # ------------------------------------------------------------------
    Write-ReguFlowBanner 'Converging list ACLs on the contract'

    # Convergence needs the COMPLETE set of principals that legitimately hold
    # access. The service account is one of them and is not in roles[], so running
    # this without knowing who it is would strip the Audit Writer grant from a
    # previous run and silently break every flow. Refusing to converge is the safe
    # failure; converging on an incomplete set is not.
    if ($script:ServiceAccountTitles.Count -eq 0) {
        if ([string]::IsNullOrWhiteSpace($ServiceAccountUpn)) {
            Write-ReguFlowNotice 'Convergence SKIPPED: without -ServiceAccountUpn this script cannot tell the flow account apart from an unwanted principal, and removing it would break every flow. Re-run with -ServiceAccountUpn to have undeclared bindings removed.'
        }
        else {
            Write-ReguFlowNotice "Convergence SKIPPED: '$ServiceAccountUpn' is not yet a user of this site, so a dry run cannot say which bindings would survive. Run without -WhatIf, or add the account to the site first."
        }
    }
    else {
        $declaredTitles = [System.Collections.Generic.List[string]]::new()
        foreach ($role in $contract.roles) { $declaredTitles.Add([string]$role.sharePointGroup) }
        foreach ($title in $script:ServiceAccountTitles) { $declaredTitles.Add($title) }

        $allRemoved = [System.Collections.Generic.List[string]]::new()
        foreach ($container in (Get-ReguFlowContainer -Contract $contract)) {
            if (-not $readyTitles.Contains($container.title)) { continue }
            $removed = @(Remove-ReguFlowUndeclaredListPrincipal -ListTitle $container.title -DeclaredTitle $declaredTitles.ToArray())
            foreach ($entry in $removed) { $allRemoved.Add($entry) }
        }

        if ($allRemoved.Count -eq 0) {
            Write-ReguFlowUnchanged 'Convergence: no undeclared principal held access on any container.'
        }
        else {
            $verb = if ($WhatIfPreference) { 'Would remove' } else { 'Removed' }
            Write-ReguFlowNotice "$verb $($allRemoved.Count) undeclared binding(s):"
            foreach ($entry in $allRemoved) { Write-Host "      $entry" -ForegroundColor Yellow }
        }
    }

    # ------------------------------------------------------------------
    # Audit Log verification.
    # ------------------------------------------------------------------
    Write-ReguFlowBanner 'Audit Log protection'
    $expectedWriters = [System.Collections.Generic.List[string]]::new()

    $adminRole = @($contract.roles | Where-Object { $_.key -eq 'ITAdmins' }) | Select-Object -First 1
    if ($null -ne $adminRole -and $adminRole.listPermissions['AuditLog'] -ne 'None') {
        $expectedWriters.Add($adminRole.sharePointGroup)
    }
    foreach ($title in $script:ServiceAccountTitles) { $expectedWriters.Add($title) }

    if (-not $readyTitles.Contains($auditListTitle)) {
        Write-ReguFlowNotice "'$auditListTitle' is not provisioned yet; the write-access verification is skipped."
    }
    elseif ($WhatIfPreference) {
        Write-ReguFlowNotice 'Skipping the Audit Log write-access verification: -WhatIf made no changes, so the live ACL is not the one being validated.'
    }
    else {
        Test-ReguFlowAuditLogIsProtected -ListTitle $auditListTitle -ExpectedWriters $expectedWriters.ToArray()
    }

    # ------------------------------------------------------------------
    # Summary.
    # ------------------------------------------------------------------
    Write-ReguFlowBanner 'Permission model applied'
    foreach ($role in $contract.roles) {
        $summary = ($role.listPermissions.Keys | Sort-Object | ForEach-Object { "$_=$($role.listPermissions[$_])" }) -join '  '
        Write-Host ("  {0,-26} {1}" -f $role.sharePointGroup, $summary) -ForegroundColor Gray
    }
    if (-not [string]::IsNullOrWhiteSpace($ServiceAccountUpn)) {
        $serviceSummary = ((Get-ReguFlowContainer -Contract $contract) |
            ForEach-Object { "$($_.key)=$(if ($_.title -eq $auditListTitle) { $script:AuditWriterRoleName } else { 'Contribute' })" }) -join '  '
        Write-Host ("  {0,-26} {1}" -f '(service account)', $serviceSummary) -ForegroundColor Gray
    }
    if ($unresolvedGroups.Count -gt 0) {
        Write-ReguFlowNotice "Unmapped Entra group(s): $($unresolvedGroups -join ', '). Create them in Entra, then re-run this script (or pass -EntraGroupOverride with explicit claims). Permissions are in place but nobody is in the SharePoint groups yet."
    }
}
catch {
    Write-Host ''
    Write-Host "ReguFlow permission configuration FAILED: $($_.Exception.Message)" -ForegroundColor Red
    Write-Verbose "Stack trace:`n$($_.ScriptStackTrace)"
    exit 1
}

exit 0
