#include <stdio.h>
#include <string.h>
#include <stdint.h>
#include "fw_config.h"
#include "crc32.h"
#include "mini_json.h"

static fw_cfg_err_t unpack_json(const char *json, fw_config_t *cfg) {
    uint8_t blob[CFG_BLOB_MAX] = {'R','C','F','G',1,1,0};
    size_t len = strlen(json);
    uint32_t crc = fw_crc32(json, len);
    for (int i=0;i<4;i++) { blob[7+i]=(uint8_t)(len>>(8*i)); blob[11+i]=(uint8_t)(crc>>(8*i)); }
    memcpy(blob+CFG_BLOB_HEADER_LEN,json,len);
    return fw_config_unpack(blob,CFG_BLOB_HEADER_LEN+len,cfg);
}
int main(void) {
    fw_config_t cfg;
    fw_config_default(&cfg);
    cfg.revision=999;
    strcpy(cfg.chip_binding,"esp8266");
    printf("factory_nonzero_revision_wrong_chip_validate=%s\n", fw_config_err_name(fw_config_validate(&cfg,NULL,NULL)));
    const char *j="{\"schema_version\":1,\"revision\":1,\"gateway_id\":\"review-c3\",\"board_id\":\"revc-v1\",\"partition_layout\":\"legacy-c3-4m-v1\",\"chip_binding\":\"esp32c3\",\"ntp\":{\"server\":\"ntp.example.invalid\",\"port\":123,\"interval_ms\":4294982296}}";
    fw_cfg_err_t u=unpack_json(j,&cfg);
    printf("large_interval_unpack=%s normalized_interval=%u validate=%s\n",fw_config_err_name(u),cfg.ntp.interval_ms,fw_config_err_name(fw_config_validate(&cfg,"revc-v1","legacy-c3-4m-v1")));
    cfg.wifi_present=true;
    strcpy(cfg.wifi.ssid,"review\"quoted\\ssid");
    cfg.wifi.password[0]='\0';
    char masked[4096];
    bool ok=fw_config_masked_json(&cfg,masked,sizeof(masked));
    mj_doc doc;
    mj_err_t je=ok?mj_parse(&doc,masked,strlen(masked)):MJ_OK;
    printf("quoted_ssid_config_validate=%s masked_serializer_ok=%d masked_json_parse_ok=%d\n",fw_config_err_name(fw_config_validate(&cfg,"revc-v1","legacy-c3-4m-v1")),ok,je==MJ_OK);
    return 0;
}
