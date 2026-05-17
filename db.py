from neo4j import GraphDatabase
import json

driver = GraphDatabase.driver(
    "bolt://localhost:7687",
    auth=("neo4j", "1905")
)

def load_json(filepath):
    with open(filepath, 'r', encoding='utf-8') as f:
        data = json.load(f)
    
    with driver.session() as session:
        target = session.execute_write(_load_captured, data["capturados"])
        session.execute_write(_load_xhr, data["xhr_profiles"], target)
        # session.execute_write(_load_xhr, data["xhr_profiles"])
    
def _load_captured(tx, captured):
    #I need the id from the target in the JSON data
    result = tx.run("""
        UNWIND $capturados AS u
        MERGE (target: Person {username: u.captured_from})
        MERGE (follower: Person {ig_id: u.id})
        SET follower.username = u.username,
            follower.full_name = u.full_name,
            follower.is_private = u.is_private,
            follower.is_verified = u.is_verified
        MERGE (follower)-[:FOLLOWS]->(target)
        RETURN collect(DISTINCT target.username) AS target_username
    """, capturados=captured)

    summary = result.single()
    return summary['target_username']

def _load_xhr(tx, xhr_profiles, target):
    #Hace lo mismo pero mantiene los key values de cada perfil xhr
    # profiles = [
    #     {"xhr_name": uname, **data}
    #     for uname, data in xhr_profiles.items()
    #     if uname in target
    # ]
    
    #No mantiene los key values del perfil, solo los **args internos
    profiles = [
        {**data}
        for data in xhr_profiles.values()
        # if data['username'] in target
    ]
    
    # if not profiles:
    #     return 0

    #El match debe ser con {ig_id: p.ig_id}
    result = tx.run("""
        UNWIND $profiles as p
        MATCH (follower:Person {ig_id: p.ig_id})
        SET follower.username = p.username,
        follower.full_name = p.full_name,
        follower.followers = p.followers,
        follower.following = p.following,
        follower.posts = p.posts,
        follower.is_verified = p.is_verified,
        follower.is_private = p.is_private,
        follower.updated_at = datetime()
    """, profiles=profiles)

load_json('followers/igScraper/ig_capture_miguel._.asimo_jdgrateroly_ricky-ggb.json')
# load_json('followers/igScraper/ig_capture_jdgrateroly_prueba5.json')
# load_json('followers/igScraper/ig_capture_ricky_ggb_prueba2.json')
driver.close()

# from neo4j import GraphDatabase
# import json

# driver = GraphDatabase.driver(
#     "bolt://localhost:7687", 
#     auth=("neo4j", "tupasswordlarga")
# )

# def cargar_capturados(filepath):
#     with open(filepath, "r", encoding="utf-8") as f:
#         data = json.load(f)
    
#     with driver.session() as session:
#         # MERGE = crea si no existe, no duplica
#         session.execute_write(_cargar_batch, data)

# def _cargar_batch(tx, capturados):
#     tx.run("""
#         UNWIND $capturados AS u
#         MERGE (target:Person {username: u.captured_from})
#         MERGE (followed:Person {username: u.username})
#         SET followed.full_name = u.full_name,
#             followed.ig_id = u.id
#         MERGE (target)-[:FOLLOWS]->(followed)
#     """, capturados=capturados)

# # Uso
# cargar_capturados("gabe.json")
# cargar_capturados("juan.json")
# # ... etc, cada JSON se mergea sin duplicar nada
# driver.close()