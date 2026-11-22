"""第七轮视觉智能接口：摄像头登记、模型资产、视觉事件与复核。

路由固定挂在 /api/r7/vision 前缀下：
    GET    /api/r7/vision/overview              概览
    GET    /api/r7/vision/cameras               摄像头列表
    POST   /api/r7/vision/cameras               登记摄像头
    PATCH  /api/r7/vision/cameras/<id>          修改摄像头
    DELETE /api/r7/vision/cameras/<id>          删除摄像头（需二次确认）
    GET    /api/r7/vision/models                模型资产列表
    POST   /api/r7/vision/models                登记模型资产（JSON 或权重上传）
    DELETE /api/r7/vision/models/<id>           删除模型资产（需二次确认）
    GET    /api/r7/vision/events                视觉事件列表
    POST   /api/r7/vision/events/<id>/review    事件复核
    GET    /api/r7/vision/stats                 统计
    GET    /api/r7/vision/cameras/<id>/stream   取流可用性

权限口径沿用 accounts 既有权限项：摄像头与统计用 field:manage，
模型资产用 system:manage，事件复核用 alert:acknowledge。
越权访问统一返回 403（不是 404），并写入平台审计。
"""
from threading import Thread

from flask import jsonify, request, url_for

import accounts
from camera_preview import CameraPreview
from lamp_inference import LampInference
from vision import VisionStore


def register_vision_api(app, runtime, platform, directory):
    """注册视觉智能路由；同一个应用重复注册时直接返回已有实例。"""
    existing = app.extensions.get('revc_vision')
    if existing is not None:
        return existing
    store = VisionStore(directory)
    preview = CameraPreview(directory)
    store.attach(platform, runtime)
    store.load()
    app.extensions['revc_vision'] = store
    lamp_inference = None
    if (preview.sources.parent / 'lamp-inference.json').is_file():
        try:
            lamp_inference = LampInference(directory, preview, store)
        except (OSError, ValueError, TypeError, KeyError) as error:
            app.logger.error('Lamp inference configuration could not load: %s', type(error).__name__)
        else:
            Thread(target=lamp_inference.run, name='lamp-inference', daemon=True).start()

    def current():
        from flask import current_app
        getter = current_app.extensions.get('revc_current_account')
        item = getter() if callable(getter) else None
        if not item:
            return {}
        return item

    def call(permission, task):
        """统一的权限闸门与错误映射。"""
        account = current()
        if not account.get('id'):
            return jsonify(error='请重新登录', code='UNAUTHORIZED'), 401
        scope = accounts.scope_of(account)
        if not accounts.can(account, permission):
            platform.record_audit(scope.get('name', ''), 'permission_denied', permission,
                                   'denied', source=request.path)
            return jsonify(error='无权执行该操作，请联系管理员开通权限。', code='FORBIDDEN'), 403
        try:
            result = task(scope, account)
            return jsonify(result) if isinstance(result, dict) else result
        except PermissionError as error:
            platform.record_audit(scope.get('name', ''), 'resource_access_denied',
                                   request.path, 'denied')
            return jsonify(error=str(error), code='FORBIDDEN'), 403
        except LookupError as error:
            platform.record_audit(scope.get('name', ''), 'resource_missing',
                                   request.path, 'not_found')
            return jsonify(error=str(error), code='NOT_FOUND'), 404
        except (ValueError, TypeError) as error:
            return jsonify(error=str(error), code='BAD_REQUEST'), 400
        except Exception:
            platform.record_audit(scope.get('name', ''), 'vision_request_failed',
                                   request.path, 'error')
            return jsonify(error='视觉智能服务暂时不可用，请稍后重试。', code='INTERNAL_ERROR'), 500

    def body():
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            raise ValueError('请求参数格式无效')
        return data

    def model_payload():
        """模型登记参数：既支持 JSON 元数据，也支持 multipart 上传权重。"""
        if not request.files:
            return body(), None
        payload = {key: value for key, value in request.form.to_dict().items()}
        upload = request.files.get('weights') or request.files.get('file')
        if upload is None or not upload.filename:
            return payload, None
        data = upload.read()
        if not data:
            raise ValueError('权重文件为空')
        return payload, {'filename': upload.filename, 'data': data}

    # ---------- 概览与统计 ----------
    @app.get('/api/r7/vision/overview')
    def r7_vision_overview():
        return call('field:manage', lambda scope, account: store.overview(scope))

    @app.get('/api/r7/vision/stats')
    def r7_vision_stats():
        return call('field:manage', lambda scope, account: store.stats(scope))

    # ---------- 摄像头 ----------
    @app.get('/api/r7/vision/lamp-inference')
    def r7_vision_lamp_inference():
        def task(scope, account):
            visible = {item['id']: item for item in store.visible('cameras', scope)}
            sample = None
            if lamp_inference and lamp_inference.camera_id in visible:
                camera = visible[lamp_inference.camera_id]
                sample = {**lamp_inference.snapshot(), 'cameraName': camera['name']}
                if not camera.get('enabled', True):
                    sample = {**sample, 'status': 'disabled', 'lamps': []}
            response = jsonify(sample=sample)
            response.headers['Cache-Control'] = 'no-store'
            return response
        return call('field:manage', task)

    @app.get('/api/r7/vision/cameras')
    def r7_vision_cameras():
        def task(scope, account):
            items = store.list_cameras(scope)
            return {'items': items, 'total': len(items)}
        return call('field:manage', task)

    @app.post('/api/r7/vision/cameras')
    def r7_create_vision_camera():
        def task(scope, account):
            camera = store.add_camera(scope, body())
            platform.record_audit(account.get('name', ''), 'vision_camera_create',
                                   camera['id'], 'success')
            return camera
        return call('field:manage', task)

    @app.patch('/api/r7/vision/cameras/<camera_id>')
    def r7_update_vision_camera(camera_id):
        def task(scope, account):
            camera = store.update_camera(scope, camera_id, body())
            platform.record_audit(account.get('name', ''), 'vision_camera_update',
                                   camera['id'], 'success')
            return camera
        return call('field:manage', task)

    @app.delete('/api/r7/vision/cameras/<camera_id>')
    def r7_delete_vision_camera(camera_id):
        def task(scope, account):
            result = store.delete_camera(scope, camera_id, body().get('confirmed') is True)
            platform.record_audit(account.get('name', ''), 'vision_camera_delete',
                                   camera_id, 'success')
            return result
        return call('field:manage', task)

    # ---------- 模型资产 ----------
    @app.get('/api/r7/vision/models')
    def r7_vision_models():
        def task(scope, account):
            items = store.list_models(scope)
            return {'items': items, 'total': len(items)}
        return call('field:manage', task)

    @app.post('/api/r7/vision/models')
    def r7_create_vision_model():
        def task(scope, account):
            payload, weights = model_payload()
            model = store.add_model(scope, payload, weights)
            platform.record_audit(account.get('name', ''), 'vision_model_create',
                                   model['id'], 'success')
            return model
        return call('system:manage', task)

    @app.delete('/api/r7/vision/models/<model_id>')
    def r7_delete_vision_model(model_id):
        def task(scope, account):
            result = store.delete_model(scope, model_id, body().get('confirmed') is True)
            platform.record_audit(account.get('name', ''), 'vision_model_delete',
                                   model_id, 'success')
            return result
        return call('system:manage', task)

    # ---------- 视觉事件与复核 ----------
    @app.post('/api/r7/vision/events')
    def r7_create_vision_event():
        def task(scope, account):
            event = store.add_event(scope, body())
            platform.record_audit(account.get('name', ''), 'vision_event_import',
                                   event['id'], 'success')
            return event
        return call('field:manage', task)

    @app.get('/api/r7/vision/events')
    def r7_vision_events():
        def task(scope, account):
            items = store.list_events(scope, status=request.args.get('status'),
                                      camera_id=request.args.get('cameraId'),
                                      limit=request.args.get('limit', 100))
            counts = {}
            for event in store.visible('events', scope):
                key = event.get('status', 'unknown')
                counts[key] = counts.get(key, 0) + 1
            return {'items': items, 'total': len(items), 'counts': counts}
        return call('field:manage', task)

    @app.post('/api/r7/vision/events/<event_id>/review')
    def r7_review_vision_event(event_id):
        def task(scope, account):
            data = body()
            event = store.review_event(scope, event_id, data.get('decision'), data.get('note', ''))
            platform.record_audit(account.get('name', ''), 'vision_event_review',
                                   event['id'], str(data.get('decision')))
            return event
        return call('alert:acknowledge', task)

    # ---------- 取流可用性 ----------
    @app.get('/api/r7/vision/cameras/<camera_id>/stream')
    def r7_vision_camera_stream(camera_id):
        def task(scope, account):
            camera = store.find('cameras', camera_id, scope)
            if not camera.get('enabled', True):
                return {'available': False, 'reason': '摄像头已停用，请先在设备配置中启用。'}
            if preview.source(camera_id):
                return {'available': True, 'format': 'mjpeg',
                        'url': url_for('r7_vision_camera_live', camera_id=camera_id)}
            if camera.get('status') != 'online':
                return {'available': False,
                        'reason': '摄像头当前状态为 ' + str(camera.get('status')) + '，请先确认取流链路是否正常。'}
            if not camera.get('url'):
                return {'available': False, 'reason': '摄像头未登记视频地址，无法提供实时画面。'}
            return {'available': True, 'url': camera['url'],
                    'protocol': camera.get('protocol'), 'channel': camera.get('channel')}
        return call('field:manage', task)

    @app.get('/api/r7/vision/cameras/<camera_id>/preview-health')
    def r7_vision_camera_preview_health(camera_id):
        def task(scope, account):
            camera = store.find('cameras', camera_id, scope)
            source = preview.source(camera_id) if camera.get('enabled', True) else None
            sample = preview.health(camera_id, source) if source else None
            response = jsonify(sample=sample)
            response.headers['Cache-Control'] = 'no-store'
            return response
        return call('field:manage', task)

    @app.get('/api/r7/vision/cameras/<camera_id>/live.mjpeg')
    def r7_vision_camera_live(camera_id):
        def task(scope, account):
            camera = store.find('cameras', camera_id, scope)
            source = preview.source(camera_id)
            if not camera.get('enabled', True) or not source:
                return jsonify(error='该摄像头尚未配置实时预览。'), 404
            return preview.stream(source)
        return call('field:manage', task)

    return store
