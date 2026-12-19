-- MySQL serializes publishers. The expected cursor also fences late Redis commands.
local meta, generation, expected = KEYS[1], ARGV[1], ARGV[2]
local mode, target, certified = ARGV[3], ARGV[4], ARGV[5]
if redis.call('INFO','server'):match('run_id:([^%s]+)') ~= ARGV[9] then return 0 end
local current = redis.call('HGET', meta, 'generation')
if mode ~= 'build' and (current ~= generation or redis.call('HGET',meta,'seq') ~= expected) then return 0 end
if mode == 'build' and (current or '') ~= ARGV[8] then return 0 end
local prefix = meta .. ':' .. generation
local active, idle, profiles, deadlines = prefix..':active', prefix..':idle', prefix..':profiles', prefix..':deadlines'
local elapsed = tonumber(ARGV[6])
local rows = cjson.decode(ARGV[7])
local function hasType(key, expectedType)
    local actual = redis.call('TYPE', key).ok
    return actual == 'none' or actual == expectedType
end
if not (hasType(active,'zset') and hasType(idle,'zset') and hasType(deadlines,'zset') and hasType(profiles,'hash')) then
    return 0
end
local size = redis.call('HLEN',profiles)
if mode ~= 'build' and (size ~= tonumber(redis.call('HGET',meta,'count'))
    or redis.call('ZCARD',active)+redis.call('ZCARD',idle) ~= size
    or redis.call('ZCARD',deadlines) ~= redis.call('ZCARD',active)) then return 0 end

-- Fail closed even if a script encounters a type or serialization error partway through.
if mode ~= 'build' then redis.call('HSET',meta,'certified','0') end
for _,row in ipairs(rows) do
    local id = row.member
    redis.call('ZREM', active, id)
    redis.call('ZREM', idle, id)
    redis.call('ZREM', deadlines, id)
    if row.profile then
        redis.call('HSET', profiles, id, row.profile)
        if row.running then
            redis.call('ZADD', active, row.value, id)
            redis.call('ZADD', deadlines, row.deadline, id)
        else
            redis.call('ZADD', idle, row.value, id)
        end
    else
        redis.call('HDEL', profiles, id)
    end
end
local due = redis.call('ZRANGEBYSCORE',deadlines,'-inf',elapsed,'WITHSCORES')
for i=1,#due,2 do
    local id = due[i]
    local value = tonumber(redis.call('ZSCORE',active,id)) + tonumber(due[i+1])
    redis.call('ZADD',idle,value,id)
    redis.call('ZREM',active,id)
    redis.call('ZREM',deadlines,id)
end
redis.call('HSET',meta,'generation',generation,'seq',target,'count',redis.call('HLEN',profiles),'certified',certified,'server',ARGV[9])
for _,key in ipairs({meta,active,idle,profiles,deadlines}) do redis.call('EXPIRE',key,259200) end
return 1
