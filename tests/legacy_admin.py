"""旧管理员写场景的真实两步验证登录辅助；不修改或绕过生产闸门。"""

import security


ORIGIN = 'http://localhost'


def login_admin(client, password, platform):
    """口令登录后，用测试 PlatformStore 的当前 TOTP 完成真实挑战。"""
    response = client.post('/api/login', json={'username': 'admin', 'password': password},
                           headers={'Origin': ORIGIN})
    if response.status_code == 200 and response.get_json().get('twoFactorRequired'):
        secret = platform.admin_two_factor().get('secret', '')
        # 测试经常在同一时间步内反复登录：清除重放状态以复用当前验证码。
        # 生产环境的防重放语义由 verify_totp_once 保证，见 tests/test_security_fixes.py。
        security.reset_totp_replay('admin', secret)
        response = client.post('/api/login/two-factor', json={'code': security.totp(secret)},
                               headers={'Origin': ORIGIN})
    return response
