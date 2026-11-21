"""第六轮：多账户与设备隔离的权限模型。

权限判定只以服务端为准。前端可以隐藏无权操作的入口，
但即使前端漏掉隐藏，服务端仍会拒绝越权请求。
"""

ROLES = ('admin', 'sub_user', 'viewer', 'operator', 'auditor')

ROLE_LABELS = {
    'admin': '管理员',
    'sub_user': '子用户',
    'viewer': '查看者',
    'operator': '操作员',
    'auditor': '审计员',
}

PERMISSIONS = (
    'user:read',
    'user:create',
    'user:update',
    'user:delete',
    'device:read',
    'device:create',
    'device:update',
    'device:delete',
    'device:control',
    'alert:read',
    'alert:acknowledge',
    'rule:read',
    'rule:write',
    'ota:read',
    'ota:execute',
    'report:export',
    'audit:read',
    'system:manage',
    'field:manage',
)

PERMISSION_LABELS = {
    'user:read': '查看用户',
    'user:create': '创建用户',
    'user:update': '修改用户',
    'user:delete': '删除用户',
    'device:read': '查看设备',
    'device:create': '添加设备',
    'device:update': '编辑设备',
    'device:delete': '删除设备',
    'device:control': '控制设备',
    'alert:read': '查看告警',
    'alert:acknowledge': '处理告警',
    'rule:read': '查看规则',
    'rule:write': '配置规则',
    'ota:read': '查看 OTA 任务',
    'ota:execute': '执行 OTA',
    'report:export': '导出报表',
    'audit:read': '查看审计日志',
    'system:manage': '系统设置',
    'field:manage': '现场作业、摄像头与运维管理',
}

ALL_PERMISSIONS = frozenset(PERMISSIONS)

ROLE_PERMISSIONS = {
    # 管理员拥有全部权限，并且是唯一能看到「全部设备」数据范围的角色。
    'admin': ALL_PERMISSIONS,
    # 子用户默认只有读取权限，其余能力由管理员逐项授予。
    'sub_user': frozenset({'device:read', 'alert:read', 'rule:read'}),
    'viewer': frozenset({'device:read', 'alert:read', 'rule:read', 'report:export', 'field:manage'}),
    'operator': frozenset({
        'device:read', 'device:control', 'alert:read', 'alert:acknowledge',
        'rule:read', 'rule:write', 'report:export',
        'field:manage',
    }),
    'auditor': frozenset({
        'device:read', 'alert:read', 'rule:read', 'audit:read', 'report:export',
        'field:manage',
    }),
}

# 基础读取权限随角色提供。其余非 OTA 权限可由管理员下发。
OTA_PERMISSIONS = frozenset({'ota:read', 'ota:execute'})
SUB_USER_GRANTS = tuple(permission for permission in PERMISSIONS
                        if permission not in OTA_PERMISSIONS | ROLE_PERMISSIONS['sub_user'])


def can_manage_user(actor, target):
    """委派的用户管理不能接管自己、管理员或同级/更高权限的账户。"""
    if is_admin(target):
        return False
    return is_admin(actor) or (actor.get('id') != target.get('id')
                               and permissions_of(target) < permissions_of(actor))


def normalize_grants(values):
    """校验管理员授予子用户的权限集合，只接受白名单内的权限。"""
    if values is None:
        return []
    if not isinstance(values, (list, tuple, set)):
        raise ValueError('权限集合格式无效')
    granted = []
    for item in values:
        if not isinstance(item, str) or item not in SUB_USER_GRANTS:
            raise ValueError('权限项无效：仅允许授予子用户可配置的能力')
        if item not in granted:
            granted.append(item)
    return sorted(granted)


def role_base_permissions(role):
    return ROLE_PERMISSIONS.get(role, frozenset())


def permissions_of(account):
    """返回账户实际拥有的权限集合：角色基础权限 + 管理员授予的额外权限。"""
    if not isinstance(account, dict):
        return frozenset()
    base = role_base_permissions(account.get('role'))
    grants = account.get('permissions') or []
    allowed = [item for item in grants if item in SUB_USER_GRANTS]
    return frozenset(base) | frozenset(allowed)


def can(account, permission):
    """判断账户是否具备某项权限。"""
    if permission not in ALL_PERMISSIONS:
        return False
    return permission in permissions_of(account)


def is_admin(account):
    return isinstance(account, dict) and account.get('role') == 'admin'


def scope_of(account):
    """生成请求范围描述：管理员看到全部，其余账户只看自己拥有的资源。"""
    if not isinstance(account, dict):
        return {'userId': '', 'admin': False, 'role': '', 'name': ''}
    return {
        'userId': account.get('id') or '',
        'admin': is_admin(account),
        'role': account.get('role') or '',
        'name': account.get('name') or '',
    }


def owns(scope, owner_user_id):
    """判断资源是否落在当前请求范围内。"""
    if not isinstance(scope, dict):
        return False
    if scope.get('admin'):
        return True
    owner = owner_user_id or ''
    return bool(owner) and owner == scope.get('userId')


def public_account(account, permissions=None):
    """公开账户视图：只暴露身份与状态，永远不含密码哈希。"""
    if not isinstance(account, dict):
        return None
    return {
        'id': account.get('id'),
        'name': account.get('name'),
        'displayName': account.get('displayName') or account.get('name'),
        'role': account.get('role'),
        'roleLabel': ROLE_LABELS.get(account.get('role'), account.get('role')),
        'active': bool(account.get('active', True)),
        'mustChangePassword': bool(account.get('mustChangePassword')),
        'createdAt': account.get('createdAt'),
        'lastLoginAt': account.get('lastLoginAt'),
        'loginFailures': int(account.get('loginFailures') or 0),
        'permissions': sorted(permissions if permissions is not None else permissions_of(account)),
    }
