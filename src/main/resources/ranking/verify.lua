local meta, gen = KEYS[1], ARGV[1]
if redis.call('HGET',meta,'generation') ~= gen or redis.call('HGET',meta,'seq') ~= ARGV[2] then return 0 end
local prefix = meta..':'..gen
local rows = cjson.decode(ARGV[3])
if redis.call('HLEN',prefix..':profiles') ~= tonumber(ARGV[4]) then return 0 end
for _,r in ipairs(rows) do
    local key = r.running and ':active' or ':idle'
    if tonumber(redis.call('ZSCORE',prefix..key,r.member)) ~= r.value
        or redis.call('HGET',prefix..':profiles',r.member) ~= r.profile then return 0 end
    if r.running and tonumber(redis.call('ZSCORE',prefix..':deadlines',r.member)) ~= r.deadline then return 0 end
end
return 1
