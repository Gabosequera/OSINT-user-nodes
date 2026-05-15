import json


def agrupar_lineas(archivo_entrada, lineas_por_grupo=2):
    grupos = []
    with open(archivo_entrada, 'r', encoding='utf-8') as f:
        # Lee todas las líneas y elimina saltos de línea extra al final
        lineas = [linea.rstrip('\n') for linea in f]
        
        # Itera sobre la lista de líneas saltando de 2 en 2
        for i in range(0, len(lineas), lineas_por_grupo):
            grupo = lineas[i:i + lineas_por_grupo]
            grupos.append(grupo)
            
    return grupos

# --- Uso del script ---
# Supongamos que tienes un archivo llamado 'datos.txt'
# Crea un archivo de ejemplo primero para probar
with open('datos.txt', 'w') as f:
    f.write("linea 1\nlinea 2\nlinea 3\nlinea 4\nlinea 5\n")

# Ejecutar la función
jd_resultado = agrupar_lineas('followers/jdgrateroly_follows_05-14-26.txt')
gabe_resultado = agrupar_lineas('followers/gabo_follows_05-14-26.txt')
miguel_resultado = agrupar_lineas('followers/miguel_follows_05-14-26.txt')

# Mostrar el resultado
# for i, grupo in enumerate(miguel_resultado):
#     print(f"Grupo {i+1}: {grupo}")

def guardar_en_json(grupos, archivo_json):
    with open(archivo_json, 'w', encoding='utf-8') as f:
        # indent=4 hace que el archivo sea legible para humanos
        json.dump(grupos, f, ensure_ascii=False, indent=4)

# Uso con el resultado del paso anterior:
guardar_en_json(jd_resultado, 'jdgrateroly.json')
guardar_en_json(gabe_resultado, 'gabe.json')
guardar_en_json(miguel_resultado, 'miguel.json')



# Mostrar el resultado
# for i, grupo in enumerate(resultado):
#     print(f"Grupo {i+1}: {grupo}")
