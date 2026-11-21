"""第八轮视觉智能接口：链路诊断、推理编排、事件可信度、媒体与设备真实状态。

路由固定挂在 /api/r8/vision 前缀下：
    GET    /api/r8/vision/cameras/diagnostics        全部摄像头连接诊断
    GET    /api/r8/vision/cameras/<id>/health        单个摄像头健康度
    POST   /api/r8/vision/cameras/<id>/recording     设置录像策略
    GET    /api/r8/vision/recording/overview        录像策略与占用概览
    GET    /api/r8/vision/jobs                       推理任务列表
    POST   /api/r8/vision/jobs                       创建推理任务
    PATCH  /api/r8/vision/jobs/<id>                  修改推理任务
    GET    /api/r8/vision/inference/metrics          推理性能面板
    POST   /api/r8/vision/inference/metrics          上报推理性能指标
    GET    /api/r8/vision/models/versions            模型版本列表
    POST   /api/r8/vision/models/<id>/hot-load       模型热加载
    POST   /api/r8/vision/models/<id>/rollout        灰度切换
    POST   /api/r8/vision/models/<id>/rollback       模型回滚
    POST   /api/r8/vision/inference/degrade          推理降级
    POST   /api/r8/vision/inference/resume           推理恢复
    GET    /api/r8/vision/events                     事件查询（含可信度过滤）
    GET    /api/r8/vision/events/<id>                事件详情
    POST   /api/r8/vision/events/<id>/status         事件状态更新
    POST   /api/r8/vision/events/<id>/review         人工复核闭环
    GET    /api/r8/vision/review/queue               复核队列
    GET    /api/r8/vision/statistics                 误报率 / 漏报率 / 平均置信度
    GET    /api/r8/vision/training-set               进入训练集的复核记录
    GET    /api/r8/vision/media                      媒体列表
    POST   /api/r8/vision/media                      登记媒体
    POST   /api/r8/vision/media/<id>/link            签发短期授权链接
    GET    /api/r8/vision/media/<id>/file            凭授权链接读取媒体
    GET    /api/r8/vision/storage                    存储统计
    POST   /api/r8/vision/storage/policy             设置保留策略
    POST   /api/r8/vision/storage/cleanup            执行保留清理
    POST   /api/r8/vision/storage/low-space          存储不足有序处理
    GET    /api/r8/vision/system-events              系统事件
    GET    /api/r8/vision/rules                      视觉规则链
    POST   /api/r8/vision/rules                      创建视觉规则
    PATCH  /api/r8/vision/rules/<id>                 修改视觉规则
    DELETE /api/r8/vision/rules/<id>                 删除视觉规则（需二次确认）
    GET    /api/r8/vision/truth                      设备真实状态概览
    GET    /api/r8/vision/truth/<role>               单设备真实状态

权限口径沿用 accounts 既有权限项：诊断、录像、事件与统计用 field:manage，
模型热加载 / 灰度 / 回滚 / 推理编排用 system:manage，人工复核用 alert:acknowledge。
越权访问统一返回 403（不是 404），并写入平台审计。
"""
from flask import Response, jsonify, request

import accounts


def _load(module_name, class_name):
    """惰性载入可选模块：模块缺失时给出明确中文原因，而不是让控制台启动失败。"""
    try:
        module = __import__(module_name)
    except ImportError as error:
        return None, '第八轮模块 ' + module_name + ' 不可用：' + str(error)
    factory = getattr(module, class_name, None)
    if factory is None:
        return None, '第八轮模块 ' + module_name + ' 缺少 ' + class_name
    return factory, ''


def register_vision_api_r8(app, runtime, platform, directory, store=None):
    """注册第八轮视觉智能路由；同一个应用重复注册时直接返回已有实例。"""
    existing = app.extensions.get('revc_vision_r8')
    if existing is not None:
        return existing

    if store is None:
        store = app.extensions.get('revc_vision')
    if store is None:
        from vision import VisionStore
        store = VisionStore(directory)
        store.attach(platform, runtime)
        store.load()

    helpers = {}
    for key, (module_name, class_name) in {
        'runtime': ('vision_runtime', 'VisionRuntime'),
        'confidence': ('vision_confidence', 'VisionConfidence'),
        'media': ('vision_media', 'VisionMedia'),
        'rules': ('vision_rules', 'VisionRules'),
    }.items():
        factory, reason = _load(module_name, class_name)
        instance = None
        if factory is not None:
            try:
                instance = factory(store, runtime)
            except TypeError:
                instance = factory(store)
        helpers[key] = (instance, reason)

    from device_truth import DeviceTruth
    truth = DeviceTruth(store, runtime, platform)
    state = {
        'store': store,
        'truth': truth,
        'helpers': helpers,
        'runtime': helpers['runtime'][0],
        'confidence': helpers['confidence'][0],
        'media': helpers['media'][0],
        'rules': helpers['rules'][0],
    }
    app.extensions['revc_vision_r8'] = state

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

    def need(key):
        """取第八轮子模块；模块不可用时明确告知，不静默返回空数据。"""
        instance, reason = state['helpers'][key]
        if instance is None:
            raise LookupError(reason or ('第八轮模块 ' + key + ' 暂不可用。'))
        return instance

    def number_arg(name, default=None, low=None, high=None):
        raw = request.args.get(name)
        if raw is None or raw == '':
            return default
        try:
            value = float(raw)
        except (TypeError, ValueError):
            raise ValueError(name + '必须是数字')
        if low is not None and value < low:
            raise ValueError(name + '超出允许范围')
        if high is not None and value > high:
            raise ValueError(name + '超出允许范围')
        return value

    # ---------- 摄像头诊断与录像 ----------
    @app.get('/api/r8/vision/cameras/diagnostics')
    def r8_vision_diagnostics():
        def task(scope, account):
            rows = need('runtime').camera_diagnostics(scope)
            return {'items': rows, 'total': len(rows)}
        return call('field:manage', task)

    @app.get('/api/r8/vision/cameras/<camera_id>/health')
    def r8_vision_camera_health(camera_id):
        def task(scope, account):
            return need('runtime').health_record(scope, camera_id)
        return call('field:manage', task)

    @app.post('/api/r8/vision/cameras/<camera_id>/recording')
    def r8_vision_camera_recording(camera_id):
        def task(scope, account):
            result = need('runtime').set_recording_policy(scope, camera_id, body())
            platform.record_audit(account.get('name', ''), 'vision_recording_policy',
                                   camera_id, 'success')
            return result
        return call('field:manage', task)

    @app.get('/api/r8/vision/recording/overview')
    def r8_vision_recording_overview():
        def task(scope, account):
            return need('runtime').recording_overview(scope)
        return call('field:manage', task)

    # ---------- 推理任务与性能 ----------
    @app.get('/api/r8/vision/jobs')
    def r8_vision_jobs():
        def task(scope, account):
            items = need('runtime').list_jobs(scope)
            return {'items': items, 'total': len(items)}
        return call('field:manage', task)

    @app.post('/api/r8/vision/jobs')
    def r8_vision_job_create():
        def task(scope, account):
            job = need('runtime').create_job(scope, body())
            platform.record_audit(account.get('name', ''), 'vision_job_create',
                                   job['id'], 'success')
            return job
        return call('system:manage', task)

    @app.patch('/api/r8/vision/jobs/<job_id>')
    def r8_vision_job_update(job_id):
        def task(scope, account):
            job = need('runtime').update_job(scope, job_id, body())
            platform.record_audit(account.get('name', ''), 'vision_job_update',
                                   job_id, 'success')
            return job
        return call('system:manage', task)

    @app.get('/api/r8/vision/inference/metrics')
    def r8_vision_inference_metrics():
        def task(scope, account):
            return need('runtime').inference_metrics(scope)
        return call('field:manage', task)

    @app.post('/api/r8/vision/inference/metrics')
    def r8_vision_inference_metrics_report():
        def task(scope, account):
            data = body()
            result = need('runtime').record_inference_metrics(
                scope, data.get('jobId', ''), data.get('metrics') or {})
            platform.record_audit(account.get('name', ''), 'vision_inference_metrics',
                                   str(data.get('jobId', '')), 'success')
            return result
        return call('system:manage', task)

    # ---------- 模型版本、灰度与回滚 ----------
    @app.get('/api/r8/vision/models/versions')
    def r8_vision_model_versions():
        def task(scope, account):
            items = need('runtime').list_model_versions(scope)
            return {'items': items, 'total': len(items)}
        return call('field:manage', task)

    @app.post('/api/r8/vision/models/<model_id>/hot-load')
    def r8_vision_model_hot_load(model_id):
        def task(scope, account):
            result = need('runtime').hot_load(scope, model_id)
            platform.record_audit(account.get('name', ''), 'vision_model_hot_load',
                                   model_id, result.get('status', 'success'))
            return result
        return call('system:manage', task)

    @app.post('/api/r8/vision/models/<model_id>/rollout')
    def r8_vision_model_rollout(model_id):
        def task(scope, account):
            data = body()
            result = need('runtime').set_rollout(scope, model_id,
                                                 data.get('rolloutState'),
                                                 data.get('canaryPercent'))
            platform.record_audit(account.get('name', ''), 'vision_model_rollout',
                                   model_id, str(data.get('rolloutState')))
            return result
        return call('system:manage', task)

    @app.post('/api/r8/vision/models/<model_id>/rollback')
    def r8_vision_model_rollback(model_id):
        def task(scope, account):
            result = need('runtime').rollback_model(scope, model_id)
            platform.record_audit(account.get('name', ''), 'vision_model_rollback',
                                   model_id, 'success')
            return result
        return call('system:manage', task)

    @app.post('/api/r8/vision/inference/degrade')
    def r8_vision_inference_degrade():
        def task(scope, account):
            data = body()
            result = need('runtime').degrade(scope, data.get('reason', '手动降级'),
                                             data.get('cameraId'))
            platform.record_audit(account.get('name', ''), 'vision_inference_degrade',
                                   str(data.get('cameraId', '')), 'success')
            return result
        return call('system:manage', task)

    @app.post('/api/r8/vision/inference/resume')
    def r8_vision_inference_resume():
        def task(scope, account):
            data = body()
            result = need('runtime').resume(scope, data.get('cameraId'))
            platform.record_audit(account.get('name', ''), 'vision_inference_resume',
                                   str(data.get('cameraId', '')), 'success')
            return result
        return call('system:manage', task)

    # ---------- 事件可信度与复核 ----------
    @app.get('/api/r8/vision/events')
    def r8_vision_events():
        def task(scope, account):
            rows = need('confidence').list_events(scope, filters={
                'status': request.args.get('status'),
                'category': request.args.get('category'),
                'cameraId': request.args.get('cameraId'),
                'grade': request.args.get('grade'),
                'riskLevel': request.args.get('riskLevel'),
                'minConfidence': number_arg('minConfidence'),
                'limit': number_arg('limit'),
            })
            return {'items': rows, 'total': len(rows)}
        return call('field:manage', task)

    @app.get('/api/r8/vision/events/<event_id>')
    def r8_vision_event_detail(event_id):
        def task(scope, account):
            return need('confidence').event_detail(scope, event_id)
        return call('field:manage', task)

    @app.post('/api/r8/vision/events/<event_id>/status')
    def r8_vision_event_status(event_id):
        def task(scope, account):
            data = body()
            result = need('confidence').update_status(scope, event_id,
                                                      data.get('status'),
                                                      data.get('note', ''))
            platform.record_audit(account.get('name', ''), 'vision_event_status',
                                   event_id, str(data.get('status')))
            return result
        return call('field:manage', task)

    @app.post('/api/r8/vision/events/<event_id>/review')
    def r8_vision_event_review(event_id):
        def task(scope, account):
            data = body()
            result = need('confidence').submit_review(
                scope, event_id, data.get('outcome'), data.get('note', ''),
                bool(data.get('intoTraining')))
            platform.record_audit(account.get('name', ''), 'vision_event_review_r8',
                                   event_id, str(data.get('outcome')))
            return result
        return call('alert:acknowledge', task)

    @app.get('/api/r8/vision/review/queue')
    def r8_vision_review_queue():
        def task(scope, account):
            rows = need('confidence').review_queue(scope, filters={
                'cameraId': request.args.get('cameraId'),
                'category': request.args.get('category'),
                'modelId': request.args.get('modelId'),
            })
            return {'items': rows, 'total': len(rows)}
        return call('field:manage', task)

    @app.get('/api/r8/vision/statistics')
    def r8_vision_statistics():
        def task(scope, account):
            return need('confidence').statistics(scope)
        return call('field:manage', task)

    @app.get('/api/r8/vision/training-set')
    def r8_vision_training_set():
        def task(scope, account):
            rows = need('confidence').training_set(scope)
            return {'items': rows, 'total': len(rows)}
        return call('field:manage', task)

    # ---------- 媒体与存储 ----------
    @app.get('/api/r8/vision/media')
    def r8_vision_media_list():
        def task(scope, account):
            rows = need('media').list_media(scope, request.args.get('eventId'),
                                            request.args.get('kind'))
            return {'items': rows, 'total': len(rows)}
        return call('field:manage', task)

    @app.post('/api/r8/vision/media')
    def r8_vision_media_register():
        def task(scope, account):
            result = need('media').register(scope, body())
            platform.record_audit(account.get('name', ''), 'vision_media_register',
                                   result['id'], 'success')
            return result
        return call('field:manage', task)

    @app.post('/api/r8/vision/media/<media_id>/link')
    def r8_vision_media_link(media_id):
        def task(scope, account):
            data = request.get_json(silent=True) or {}
            ttl = data.get('ttlSeconds', 300)
            result = need('media').issue_link(scope, media_id, ttl)
            platform.record_audit(account.get('name', ''), 'vision_media_link',
                                   media_id, 'success')
            return result
        return call('field:manage', task)

    @app.get('/api/r8/vision/media/<media_id>/file')
    def r8_vision_media_file(media_id):
        account = current()
        if not account.get('id'):
            return jsonify(error='请重新登录', code='UNAUTHORIZED'), 401
        scope = accounts.scope_of(account)
        token = request.args.get('token', '')
        try:
            data, content_type, filename = need('media').read_media(scope, media_id, token)
        except PermissionError as error:
            platform.record_audit(scope.get('name', ''), 'resource_access_denied',
                                   request.path, 'denied')
            return jsonify(error=str(error), code='FORBIDDEN'), 403
        except LookupError as error:
            return jsonify(error=str(error), code='NOT_FOUND'), 404
        except (ValueError, TypeError) as error:
            return jsonify(error=str(error), code='BAD_REQUEST'), 400
        response = Response(data, mimetype=content_type or 'application/octet-stream')
        response.headers['Content-Disposition'] = 'inline; filename="' + (filename or 'media') + '"'
        response.headers['Cache-Control'] = 'no-store'
        response.headers['X-Content-Type-Options'] = 'nosniff'
        return response

    @app.get('/api/r8/vision/storage')
    def r8_vision_storage():
        def task(scope, account):
            return need('media').storage_status(scope)
        return call('field:manage', task)

    @app.post('/api/r8/vision/storage/policy')
    def r8_vision_storage_policy():
        def task(scope, account):
            result = need('media').set_policy(scope, body())
            platform.record_audit(account.get('name', ''), 'vision_storage_policy',
                                   'default', 'success')
            return result
        return call('system:manage', task)

    @app.post('/api/r8/vision/storage/cleanup')
    def r8_vision_storage_cleanup():
        def task(scope, account):
            result = need('media').apply_retention(scope)
            platform.record_audit(account.get('name', ''), 'vision_storage_cleanup',
                                   'default', 'success')
            return result
        return call('system:manage', task)

    @app.post('/api/r8/vision/storage/low-space')
    def r8_vision_storage_low_space():
        def task(scope, account):
            result = need('media').handle_low_space(scope)
            platform.record_audit(account.get('name', ''), 'vision_storage_low_space',
                                   'default', 'success')
            return result
        return call('system:manage', task)

    @app.get('/api/r8/vision/system-events')
    def r8_vision_system_events():
        def task(scope, account):
            rows = need('runtime').system_events(scope, number_arg('limit', 100, 1, 500))
            return {'items': rows, 'total': len(rows)}
        return call('field:manage', task)

    # ---------- 视觉规则链 ----------
    @app.get('/api/r8/vision/rules')
    def r8_vision_rules():
        def task(scope, account):
            rows = need('rules').list_rules(scope)
            return {'items': rows, 'total': len(rows)}
        return call('field:manage', task)

    @app.post('/api/r8/vision/rules')
    def r8_vision_rule_create():
        def task(scope, account):
            rule = need('rules').create_rule(scope, body())
            platform.record_audit(account.get('name', ''), 'vision_rule_create',
                                   rule['id'], 'success')
            return rule
        return call('system:manage', task)

    @app.patch('/api/r8/vision/rules/<rule_id>')
    def r8_vision_rule_update(rule_id):
        def task(scope, account):
            rule = need('rules').update_rule(scope, rule_id, body())
            platform.record_audit(account.get('name', ''), 'vision_rule_update',
                                   rule_id, 'success')
            return rule
        return call('system:manage', task)

    @app.delete('/api/r8/vision/rules/<rule_id>')
    def r8_vision_rule_delete(rule_id):
        def task(scope, account):
            data = request.get_json(silent=True) or {}
            result = need('rules').delete_rule(scope, rule_id, data.get('confirmed') is True)
            platform.record_audit(account.get('name', ''), 'vision_rule_delete',
                                   rule_id, 'success')
            return result
        return call('system:manage', task)

    # ---------- 设备真实状态 ----------
    @app.get('/api/r8/vision/truth')
    def r8_vision_truth():
        def task(scope, account):
            return truth.overview(scope)
        return call('device:read', task)

    @app.get('/api/r8/vision/truth/<role>')
    def r8_vision_truth_detail(role):
        def task(scope, account):
            return truth.device_truth(scope, role)
        return call('device:read', task)

    return state
